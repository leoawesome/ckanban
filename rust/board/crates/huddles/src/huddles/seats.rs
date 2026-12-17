//! A helper seat's AI at run time: `seat_ai`'s rules applied before every helper run (`Agents::settle_ai`), the
//! wait and pause timers of held seats, and carrying on after them (`resume_seat`).
//!
//! - `settle_ai` reads the AIs' states off the runtime (`RunLoop::ai_infos` on the blocking pool), adds the usage
//!   limits helpers' runs hit (`Agents::limits`, until their reset), a Claude run that ended signed out
//!   (`Agents::signed_out`) and Claude being off once the huddle's Claude budget is spent (`claudeCapped`), decides, then writes the seat's `aiState`, `runsOn`, status and notes under the
//!   room's lock.
//! - A held seat (waiting or paused) has status "paused" and one timer task (`Agents::timers`): it sleeps until the
//!   seat is due (its reset, or a later check), a waiting seat also looks every 30 s whether the huddle would stall
//!   without it (nothing else going on), and then decides again. No request path polls; a restart arms them again
//!   (`rearm_timers`, from `after_recover`).
//! - No loops: a held seat starts nothing (deliveries skip it); a timer is replaced, never doubled; a fired timer
//!   that finds the AI still out re-arms for the next reset, at least a minute later.

use std::sync::Arc;
use std::time::Duration;

use serde_json::{Map, Value};

use super::agents::{Agents, digest, typed_p};
use super::model::*;
use super::seat_account;
use super::seat_ai::{self, Ctx, Decision, Step};
use super::service::Huddles;
use crate::prompts::huddle as hp;
use crate::provider::choice::AiInfo;
use crate::provider::{CLAUDE, provider_name};

/// How often a waiting seat checks whether the huddle would stall without it.
const STALL_CHECK: Duration = Duration::from_secs(30);
/// Longest single sleep of a paused seat's timer: the runtime's clock stands still while the Mac sleeps, so a long
/// pause looks at the real time in between.
const LONG_SLEEP: Duration = Duration::from_secs(60);

fn now_ms() -> f64 {
    ckanban_core::time::now_ms()
}

fn clock(at: f64) -> String {
    crate::runloop::limit::clock_time(at, now_ms())
}

impl Agents {
    /// Every AI's state for a seat of huddle `h`: the board's, plus the limits helpers hit (until their reset) and
    /// Claude off once the huddle's Claude budget is spent.
    pub(super) async fn ais_now(&self, h: &Obj) -> Vec<AiInfo> {
        let board = self.board.clone();
        let ais = tokio::task::spawn_blocking(move || board.ai_infos()).await.unwrap_or_default();
        self.with_hits(ais, b(h, "claudeCapped"))
    }

    /// The board's AI states plus what helpers' runs hit since; `capped`: the huddle's Claude budget is spent.
    fn with_hits(&self, mut ais: Vec<AiInfo>, capped: bool) -> Vec<AiInfo> {
        let now = now_ms();
        let limits = {
            let mut l = self.limits.lock();
            l.retain(|_, (_, until)| *until > now);
            l.clone()
        };
        let signed_out = self.signed_out.lock().as_ref().is_some_and(|s| s.holds(self.login_changes(), now));
        for a in ais.iter_mut() {
            if a.id == CLAUDE && a.ready && signed_out {
                a.ready = false;
                a.why = Some("Claude isn't signed in.".into());
            }
            if let Some((r, _)) = limits.get(a.id) {
                let known = a.reset_at.as_deref().and_then(ckanban_core::time::parse_date).filter(|_| a.at_limit).unwrap_or(0.0);
                a.at_limit = true;
                a.reset_at = Some(ckanban_core::time::iso(r.max(known)));
            }
            if a.id == CLAUDE && capped {
                a.at_limit = true;
                a.reset_at = None;
                a.why = Some("This huddle's budget for Claude is spent".into());
            }
        }
        ais
    }

    fn login_changes(&self) -> u64 {
        self.board.claude_login().map_or(0, |c| c.changes())
    }

    /// A helper's Claude run ended because Claude isn't signed in: seats stay off Claude for a while, and the board
    /// checks its sign-in now.
    pub(super) fn claude_signed_out(&self) {
        let changes = self.login_changes();
        let mut s = self.signed_out.lock();
        *s = Some(seat_ai::SignedOut::after(s.as_ref(), changes, now_ms()));
        drop(s);
        if let Some(c) = self.board.claude_login() {
            c.check_soon();
        }
    }

    /// A helper's run on a picked Claude account ended because that account isn't signed in: seats count it as signed
    /// out for a while (`SignedOut`), and the board checks its sign-in now.
    pub(super) fn account_signed_out(&self, id: &str) {
        let changes = self.login_changes();
        let mut m = self.acct_signed_out.lock();
        let next = seat_ai::SignedOut::after(m.get(id), changes, now_ms());
        m.insert(id.to_string(), next);
        drop(m);
        if let Some(c) = self.board.claude_login() {
            c.check_soon();
        }
    }

    /// Every Claude account as a seat with a picked account sees it now: out of usage (its saved mark or numbers, or a
    /// limit a helper's run hit) and signed in (its own login; a helper's run that ended signed out). Blocking parts
    /// (the small accounts file, a Keychain question per account) run on the blocking pool; only asked for a seat
    /// whose teammate picked an account.
    pub(super) async fn accounts_now(&self) -> Vec<seat_account::Acct> {
        let me = self.arc();
        tokio::task::spawn_blocking(move || me.accounts_blocking()).await.unwrap_or_default()
    }

    fn accounts_blocking(&self) -> Vec<seat_account::Acct> {
        let now = now_ms();
        let limits = {
            let mut l = self.acct_limits.lock();
            l.retain(|_, (_, until)| *until > now);
            l.clone()
        };
        let changes = self.login_changes();
        let off: Vec<String> = self.acct_signed_out.lock().iter().filter(|(_, s)| s.holds(changes, now)).map(|(k, _)| k.clone()).collect();
        super::meeting::accounts_of(&self.board.root, &limits, &off, now)
    }

    /// The AIs and accounts for a meeting that isn't there yet (`GET /tickets/:id/meeting/options`). Blocking.
    pub(super) fn people_now_blocking(&self) -> super::meeting::Now {
        super::meeting::Now { ais: self.with_hits(self.board.ai_infos(), false), accts: self.accounts_blocking() }
    }

    /// Decides the seat's AI now and, on Claude, its account (`seat_account`), and writes what changed; Some(what to
    /// run on, the Claude account picked for it) when it can run now (None account: the one the board's other runs
    /// use). A seat that waits or pauses gets its timer.
    pub(super) async fn settle_ai(&self, slug: &str, hid: &str, handle: &str) -> Result<Option<(seat_ai::RunOn, Option<String>)>, String> {
        let (h, p) = self.op_read(slug, hid, handle).await.ok_or_else(|| format!("huddle {hid} not found"))?;
        // A meeting that waits until everyone can come: it looks again later, or starts now (which starts every seat).
        if super::meeting::waiting(&h) {
            if let Some(until) = self.meeting_wait(slug, hid, &h).await {
                self.arm(slug, hid, handle, until, false);
            }
            return Ok(None);
        }
        let profile = self.board.profile(slug);
        let ais = self.ais_now(&h).await;
        let stalled = {
            let (sl, hi, ha) = (slug.to_string(), hid.to_string(), handle.to_string());
            self.op(move |h| !h.others_busy(&sl, &hi, &ha)).await.unwrap_or(false)
        };
        let now = now_ms();
        let mut d = seat_ai::decide(&p, &Ctx { profile: profile.as_ref(), ais: &ais, now, stalled, clock: &clock });
        let saved = seat_ai::saved_of(&p, &ais).provider;
        // On Claude with an account picked: which account, or a wait for it.
        let mut account = None;
        let mut fallback = None;
        if let Step::Run(on) = &d.step
            && on.ai == CLAUDE
            && seat_account::saved_account(&p).is_some()
        {
            let list = self.accounts_now().await;
            let a = seat_account::decide(&p, &list, now, stalled, &clock);
            if a.was_waiting {
                // The wait was for the account: the AI's "can run again" line isn't the news.
                d.back = None;
            }
            fallback = a.fallback;
            match a.step {
                seat_account::AStep::Run(id) => {
                    account = id;
                    if a.note.is_some() {
                        d.note = a.note;
                        d.alert = false;
                    }
                    if a.back.is_some() {
                        d.back = a.back;
                    }
                }
                seat_account::AStep::Wait(until) => {
                    d = Decision { step: Step::Wait(until), state: a.wait_state, note: a.note, alert: false, model_note: d.model_note, back: None };
                }
            }
        }
        let (sl, hi, ha, d2) = (slug.to_string(), hid.to_string(), handle.to_string(), d.clone());
        self.op(move |h| {
            if let Some(f) = fallback {
                let _ = h.update_p(&sl, &hi, &ha, Map::from_iter([("acctFallback".to_string(), f)]));
            }
            apply(h, &sl, &hi, &ha, &d2, saved)
        })
        .await;
        Ok(match d.step {
            Step::Run(on) => Some((on, account)),
            Step::Wait(until) => {
                self.arm(slug, hid, handle, until, true);
                None
            }
            Step::Pause(until) => {
                self.arm(slug, hid, handle, until.unwrap_or(now + seat_ai::RECHECK_MS), false);
                None
            }
        })
    }

    /// The seat's timer: replaces any it had.
    pub(super) fn arm(&self, slug: &str, hid: &str, handle: &str, due: f64, waiting: bool) {
        let me = self.arc();
        let (sl, hi, ha) = (slug.to_string(), hid.to_string(), handle.to_string());
        let task = self.rt.spawn(async move { me.timer(sl, hi, ha, due, waiting).await });
        if let Some(old) = self.timers.lock().insert(Huddles::key(slug, hid, handle), task.abort_handle()) {
            old.abort();
        }
    }

    async fn timer(self: Arc<Self>, slug: String, hid: String, handle: String, due: f64, waiting: bool) {
        loop {
            let left = (due - now_ms()).max(0.0);
            let sleep = Duration::from_millis(left as u64);
            tokio::time::sleep(sleep.min(if waiting { STALL_CHECK } else { LONG_SLEEP })).await;
            let (sl, hi, ha) = (slug.clone(), hid.clone(), handle.clone());
            let seen = self
                .op(move |h| {
                    let x = h.load(&sl, &hi)?;
                    let p = participant(&x, &ha)?;
                    Some((s(&x, "status") != "closed" && seat_ai::held(p), !h.others_busy(&sl, &hi, &ha)))
                })
                .await
                .flatten();
            let Some((held, stalled)) = seen else { break };
            if !held {
                break;
            }
            if now_ms() < due && !(waiting && stalled) {
                continue;
            }
            self.timers.lock().remove(&Huddles::key(&slug, &hid, &handle));
            if let Ok(Some(_)) = self.settle_ai(&slug, &hid, &handle).await {
                let me = self.clone();
                self.op(move |h| me.resume_seat(h, &slug, &hid, &handle)).await;
            }
            return;
        }
        self.timers.lock().remove(&Huddles::key(&slug, &hid, &handle));
    }

    /// Every held seat of huddle `hid` looks again now (after a resume that added budget: Claude may run again).
    pub(super) fn recheck_held_now(&self, h: &Huddles, slug: &str, hid: &str) {
        let Some(x) = h.load(slug, hid) else { return };
        let now = now_ms();
        for p in participants(&x).into_iter().filter(|p| s(p, "kind") == "agent" && seat_ai::held(p)) {
            let waiting = p.get("aiState").and_then(|v| v.get("state")).and_then(Value::as_str) == Some("waiting");
            self.arm(slug, hid, s(p, "handle"), now, waiting);
        }
    }

    /// After a restart: every held seat of the board's open huddles gets its timer again.
    pub(super) fn rearm_timers(&self, h: &Huddles, slug: &str) {
        let now = now_ms();
        for x in h.files.open(slug).iter() {
            for p in participants(x).into_iter().filter(|p| s(p, "kind") == "agent") {
                if let Some(due) = seat_ai::due(p, now) {
                    let waiting = p.get("aiState").and_then(|v| v.get("state")).and_then(Value::as_str) == Some("waiting");
                    self.arm(slug, s(x, "id"), s(p, "handle"), due, waiting);
                }
            }
        }
    }

    /// A seat carries on after its AI hit a limit or its wait or pause ended: with what it hasn't read (system notes
    /// too), or the plain words to carry on.
    pub(super) fn resume_seat(&self, h: &Huddles, slug: &str, hid: &str, handle: &str) {
        let Some(x) = h.load(slug, hid) else { return };
        let Some(p) = participant(&x, handle).cloned() else { return };
        if s(&x, "status") != "live" || matches!(s(&p, "status"), "stopped" | "done") || seat_ai::held(&p) || Self::shutting_down(h) {
            return;
        }
        if self.run(slug, hid, handle).is_some() {
            h.deliver_now(slug, hid, handle);
            return;
        }
        if self.hold_for_restart(h, slug, hid, handle) {
            return;
        }
        let (d, tagged, prev) = match h.take_unread(slug, hid, handle, true) {
            Ok(Some((unread, tagged, prev))) => (digest(&x, &unread), tagged, Some(prev)),
            _ => (String::new(), false, None),
        };
        let text = if !b(&p, "sessionStarted") {
            hp::huddle_agent_prompt("start", &typed_p(&p), &d, false, None)
        } else if d.is_empty() {
            "Your AI can run again: carry on with your job where you stopped.".to_string()
        } else {
            hp::huddle_agent_prompt("wake", &typed_p(&p), &d, tagged, None)
        };
        self.run_agent(h, slug, hid, handle, text, prev);
    }
}

/// A helper's turn or run worked: the "can run again" note its seat kept (`aiBack`) goes out now, and a later wait or pause
/// gets its note again. Under the room's lock.
pub(super) fn ran_ok(h: &Huddles, slug: &str, hid: &str, handle: &str) {
    let Some(x) = h.load(slug, hid) else { return };
    let Some(p) = participant(&x, handle) else { return };
    if p.get("aiHeld").is_none_or(Value::is_null) && p.get("aiBack").is_none_or(Value::is_null) {
        return;
    }
    let back = opt_s(p, "aiBack").map(str::to_string);
    let mut patch = Map::new();
    patch.insert("aiHeld".into(), Value::Null);
    patch.insert("aiBack".into(), Value::Null);
    let _ = h.update_p(slug, hid, handle, patch);
    if let Some(n) = back {
        let _ = h.system(slug, hid, &n, &[]);
    }
}

/// Writes a decision on the seat: `aiState`, `runsOn`, its status ("paused" while held), the one alert, the notes.
fn apply(h: &Huddles, slug: &str, hid: &str, handle: &str, d: &Decision, saved: &str) {
    let Some(x) = h.load(slug, hid) else { return };
    let Some(p) = participant(&x, handle).cloned() else { return };
    let was_held = seat_ai::held(&p);
    // Read again here: two settles close together decide on the same old participant, and only one may alert.
    let alert = d.alert && !b(&p, "aiAlerted");
    let mut patch = Map::new();
    patch.insert("aiState".into(), d.state.clone().unwrap_or(Value::Null));
    if alert {
        patch.insert("aiAlerted".into(), true.into());
    }
    let reason = d.state.as_ref().and_then(|v| v.get("reason")).and_then(Value::as_str).unwrap_or("").to_string();
    let held = match d.step {
        Step::Wait(u) => Some(format!("{reason}; waiting for it until {}", clock(u))),
        Step::Pause(Some(u)) => Some(format!("{reason}; paused until {}", clock(u))),
        Step::Pause(None) => Some(format!("{reason}; paused until an AI can run")),
        Step::Run(_) => None,
    };
    match &held {
        Some(why) => {
            if !matches!(s(&p, "status"), "stopped" | "done") {
                patch.insert("status".into(), "paused".into());
            }
            patch.insert("statusReason".into(), why.clone().into());
        }
        None if s(&p, "status") == "paused" => {
            patch.insert("status".into(), "idle".into());
            patch.insert("statusReason".into(), Value::Null);
            // Paused time doesn't count toward the huddle's idle checks.
            patch.insert("idleAt".into(), ckanban_core::time::iso(now_ms()).into());
        }
        None => {}
    }
    if let Step::Run(on) = &d.step {
        patch.insert("runsOn".into(), on.to_json());
    }
    // The reason whose note is out stays until a run works (`ran_ok`); the "can run again" note waits for that run.
    if held.is_some() && d.note.is_some() {
        patch.insert("aiHeld".into(), reason.clone().into());
    }
    if let Some(back) = &d.back {
        patch.insert("aiBack".into(), back.clone().into());
    }
    let model_note = d.model_note.clone().filter(|_| !b(&p, "modelNoted"));
    if model_note.is_some() {
        patch.insert("modelNoted".into(), true.into());
    }
    let changed = patch.iter().any(|(k, v)| p.get(k) != Some(v));
    if changed {
        let _ = h.update_p(slug, hid, handle, patch);
    }
    if let Some(n) = model_note {
        let _ = h.system(slug, hid, &n, &[]);
    }
    if let Some(n) = &d.note {
        if alert {
            let text = format!("{n} @you: heads-up, you picked {} for @{handle} by hand.", provider_name(saved));
            let _ = h.system(slug, hid, &text, &[USER_HANDLE]);
        } else {
            let _ = h.system(slug, hid, n, &[]);
        }
    }
    // A lead that isn't the host: @main collects the findings meanwhile (the host's own move is `host_moved`'s).
    if held.is_some() && !was_held && b(&p, "lead") && opt_s(&x, "host") != Some(handle) && participant(&x, MAIN_HANDLE).is_some() {
        let _ = h.system(slug, hid, &format!("@{MAIN_HANDLE}: @{handle} (a lead) is paused, so collect the findings until it is back."), &[MAIN_HANDLE]);
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use serde_json::{Map, Value, json};

    use super::apply;
    use crate::huddles::model::{participant, s};
    use crate::huddles::seat_ai::{self, Ctx, Step};
    use crate::huddles::service::Huddles;
    use crate::provider::choice::{self, AiInfo};
    use crate::provider::{CLAUDE, CODEX, ModelChoice};
    use crate::team::Team;
    use crate::team::ai::AiSource;

    const NOW: f64 = 1_800_000_000_000.0;

    /// Claude ready; Codex ready or at its usage limit for two hours.
    fn ais(codex_ok: bool) -> Vec<AiInfo> {
        let mut list = choice::offline_ais();
        list[0].ready = true;
        list[1] = AiInfo {
            id: CODEX,
            ready: true,
            why: None,
            at_limit: !codex_ok,
            reset_at: (!codex_ok).then(|| ckanban_core::time::iso(NOW + 2.0 * 3_600_000.0)),
            models: vec![ModelChoice { id: "gpt-6.1-sol".into(), label: "GPT-6.1 Sol".into(), efforts: vec!["medium".into()], default: true, default_effort: None }],
        };
        list
    }

    struct Ready;
    impl AiSource for Ready {
        fn ais(&self) -> Vec<AiInfo> {
            ais(true)
        }
    }

    fn clock(_: f64) -> String {
        "later".into()
    }

    struct Board {
        _d: tempfile::TempDir,
        root: std::path::PathBuf,
        tickets: Arc<crate::tickets::writer::Tickets>,
        hs: Arc<Huddles>,
    }

    /// A board with a teammate @picky the user put on Codex by hand.
    fn board() -> Board {
        let d = tempfile::tempdir().unwrap();
        let root = d.path().join("data");
        let project = d.path().join("project");
        std::fs::create_dir_all(root.join("profiles/b/tickets")).unwrap();
        std::fs::create_dir_all(&project).unwrap();
        let profile = json!({ "name": "B", "slug": "b", "path": project, "createdAt": "2026-11-01T00:00:00.000Z" });
        std::fs::write(root.join("profiles/b/profile.json"), profile.to_string()).unwrap();
        let tickets = crate::tickets::writer::Tickets::new(
            crate::index::Index::new(&root),
            Arc::new(crate::bus::Bus::new()),
            Arc::new(crate::api::StandIn),
            Arc::new(|s: &str| s.to_string()),
        );
        let team = Arc::new(Team::new(&root));
        team.set_ais(Arc::new(Ready));
        team.save_preset("b", Some(&json!({ "name": "picky", "prompt": "Check.", "provider": "codex", "providerPicked": true })), Some(&json!("board"))).unwrap();
        let hs = Huddles::new(&root, team);
        hs.attach(tickets.clone(), Arc::new(crate::api::StandIn));
        Board { _d: d, root, tickets, hs }
    }

    fn huddle(b: &Board, title: &str) -> String {
        let mut m = Map::new();
        m.insert("title".into(), title.into());
        m.insert("body".into(), "Host.".into());
        let t = b.tickets.create("b", m).unwrap().id.clone();
        let h = b.hs.create("b", &t, vec![json!({ "preset": "picky" })], None, None, None, None).unwrap();
        h["id"].as_str().unwrap().to_string()
    }

    fn picky(b: &Board, hid: &str) -> crate::huddles::model::Obj {
        participant(&b.hs.get("b", hid).unwrap(), "picky").cloned().unwrap()
    }

    fn heads_ups(b: &Board, hid: &str) -> usize {
        std::fs::read_to_string(b.root.join(format!("profiles/b/huddles/{hid}.messages.jsonl")))
            .unwrap()
            .lines()
            .filter(|l| serde_json::from_str::<Value>(l).unwrap()["text"].as_str().unwrap_or("").contains("heads-up"))
            .count()
    }

    /// A board with only Claude: signed out, or (its check says) signed in.
    fn claude_only(signed_in: bool) -> Vec<AiInfo> {
        let mut list = choice::offline_ais();
        for a in list.iter_mut() {
            a.ready = a.id == CLAUDE && signed_in;
            a.why = (!a.ready).then(|| if a.id == CLAUDE { "Claude isn't signed in.".to_string() } else { "Not installed.".to_string() });
        }
        list
    }

    fn seat_notes(b: &Board, hid: &str, handle: &str) -> Vec<String> {
        std::fs::read_to_string(b.root.join(format!("profiles/b/huddles/{hid}.messages.jsonl")))
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str::<Value>(l).unwrap()["text"].as_str().unwrap_or("").to_string())
            .filter(|t| t.starts_with(&format!("@{handle}: ")))
            .collect()
    }

    #[test]
    fn a_claude_only_seat_whose_runs_end_signed_out_says_so_once_across_retries() {
        let b = board();
        b.hs.team.save_preset("b", Some(&json!({ "name": "solo", "prompt": "Check.", "provider": "claude", "providerPicked": false })), Some(&json!("board"))).unwrap();
        let mut m = Map::new();
        m.insert("title".into(), "Signed out".into());
        m.insert("body".into(), "Host.".into());
        let t = b.tickets.create("b", m).unwrap().id.clone();
        let hid = b.hs.create("b", &t, vec![json!({ "preset": "solo" })], None, None, None, None).unwrap()["id"].as_str().unwrap().to_string();
        let settle = |signed_in: bool, at: f64| {
            let p = participant(&b.hs.get("b", &hid).unwrap(), "solo").cloned().unwrap();
            let d = seat_ai::decide(&p, &Ctx { profile: None, ais: &claude_only(signed_in), now: at, stalled: false, clock: &clock });
            apply(&b.hs, "b", &hid, "solo", &d, CLAUDE);
            d
        };
        // Its run ended signed out: paused. Then each retry: the check says signed in, the run ends signed out again.
        assert!(matches!(settle(false, NOW).step, Step::Pause(None)));
        for i in 1..4 {
            let at = NOW + f64::from(i) * 900_000.0;
            assert!(matches!(settle(true, at).step, Step::Run(_)));
            assert!(matches!(settle(false, at + 1_000.0).step, Step::Pause(None)));
        }
        let notes = seat_notes(&b, &hid, "solo");
        assert_eq!(notes.len(), 1, "{notes:?}");
        assert!(notes[0].starts_with("@solo: Claude isn't signed in, and no other AI can run. Paused"), "{notes:?}");

        // Signed in for real: the next run works, and only then does the huddle say it is back.
        assert!(matches!(settle(true, NOW + 4_000_000.0).step, Step::Run(_)));
        assert_eq!(seat_notes(&b, &hid, "solo").len(), 1);
        super::ran_ok(&b.hs, "b", &hid, "solo");
        super::ran_ok(&b.hs, "b", &hid, "solo");
        let notes = seat_notes(&b, &hid, "solo");
        assert_eq!(notes[1..], ["@solo: Claude can run again. Back on Claude.".to_string()], "{notes:?}");
        // Something changed since: a later sign-out gets its note again.
        assert!(matches!(settle(false, NOW + 5_000_000.0).step, Step::Pause(None)));
        assert_eq!(seat_notes(&b, &hid, "solo").len(), 3);
    }

    #[test]
    fn a_seat_that_cant_run_alerts_the_user_once_even_when_two_settles_race() {
        let b = board();
        let hid = huddle(&b, "Limit");
        let out = ais(false);
        // Two settles close together decide on the same participant read before either wrote.
        let p = picky(&b, &hid);
        let d1 = seat_ai::decide(&p, &Ctx { profile: None, ais: &out, now: NOW, stalled: false, clock: &clock });
        let d2 = seat_ai::decide(&p, &Ctx { profile: None, ais: &out, now: NOW, stalled: false, clock: &clock });
        assert!(d1.alert && d2.alert);
        assert!(matches!(d1.step, Step::Run(ref on) if on.ai == CLAUDE));
        apply(&b.hs, "b", &hid, "picky", &d1, CODEX);
        apply(&b.hs, "b", &hid, "picky", &d2, CODEX);
        assert_eq!(heads_ups(&b, &hid), 1);
        // A later settle reads the seat again: no second alert.
        let d3 = seat_ai::decide(&picky(&b, &hid), &Ctx { profile: None, ais: &out, now: NOW + 60_000.0, stalled: false, clock: &clock });
        assert!(!d3.alert);
        apply(&b.hs, "b", &hid, "picky", &d3, CODEX);
        assert_eq!(heads_ups(&b, &hid), 1);
    }

    #[test]
    fn a_seat_that_fell_back_starts_on_its_teammates_saved_ai_in_the_next_huddle() {
        let b = board();
        let hid = huddle(&b, "First");
        let p = picky(&b, &hid);
        let d = seat_ai::decide(&p, &Ctx { profile: None, ais: &ais(false), now: NOW, stalled: false, clock: &clock });
        apply(&b.hs, "b", &hid, "picky", &d, CODEX);
        let fell = picky(&b, &hid);
        assert_eq!(fell["aiState"]["state"], "fallback");
        assert_eq!(seat_ai::now_ai(&fell), CLAUDE);
        // Codex is back: this huddle stays on Claude.
        let again = seat_ai::decide(&fell, &Ctx { profile: None, ais: &ais(true), now: NOW + 60_000.0, stalled: false, clock: &clock });
        assert!(matches!(again.step, Step::Run(ref on) if on.ai == CLAUDE));
        b.hs.close("b", &hid, None, false).unwrap();

        // The next huddle seats @picky on Codex again, with no fallback, alert or note carried over.
        let next = huddle(&b, "Second");
        let p = picky(&b, &next);
        assert_eq!(p["savedAi"]["provider"], "codex");
        assert_eq!(p["savedAi"]["picked"], true);
        for k in ["aiState", "aiAlerted", "runsOn"] {
            assert!(p.get(k).is_none_or(Value::is_null), "{k}: {p:?}");
        }
        let d = seat_ai::decide(&p, &Ctx { profile: None, ais: &ais(true), now: NOW + 120_000.0, stalled: false, clock: &clock });
        assert!(matches!(d.step, Step::Run(ref on) if on.ai == CODEX), "{:?}", d.step);
        assert!(d.note.is_none() && !d.alert);
        assert_eq!(s(&p, "status"), "idle");
    }
}
