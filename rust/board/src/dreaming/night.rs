//! One night: every switched-on board with something new, one after the other, in parts that fit one call. For each part:
//! read, ask the finder, check its answer, ask both reviewers at once, write down what was agreed (`journal.json`), do
//! it, then move the board's place on. A stop at any moment loses nothing: before the journal the part is read again,
//! after it the journal is finished at the next start, and each step knows when it was done already.
//!
//! `Dreaming::start` is the only place that starts a night: at the set time, or later when the Mac slept or the board was
//! off then, and for Run now.

use std::ops::Range;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use serde_json::{Value, json};

use ckanban_core::time::{day_key, iso, now_ms, value_ms};

use super::ask::{self, Habit, Notes, Part, Verdict};
use super::change::{DOING, Done, Proposal};
use super::known::{self, Known};
use super::lookup::{self, Place};
use super::read::{self, New, Ways, one_line};
use super::things::Thing;
use super::store::{self, DAY_MS, Files, list, s};
use super::{Dreaming, Fail, Running, project, test_stop};
use crate::extras::learner::DREAMING;
use crate::provider;
use crate::runs::retry::is_limit_text;
use crate::runs::side_call::{SideCallInput, SideCallResult};
use crate::team::memory;
use crate::team::jobs::{JobRun, SMALL};
use crate::team::notes::note_key;

pub(crate) const STOPPED_REASON: &str = "The board stopped before Dreaming was done.";

/// A long prompt with a long answer.
const CALL_MS: u64 = 900_000;
/// A restart that waited too long holds new work and then goes on whatever runs. A night starts only with this much time
/// left before that, and goes on to the next board or part only with `PART_ROOM_MS`: most parts take a few minutes.
const NIGHT_ROOM_MS: f64 = 60.0 * 60_000.0;
const PART_ROOM_MS: f64 = CALL_MS as f64;
/// Records written in the last moment wait for the next night, so no half written line is missed.
const SETTLE_MS: f64 = 30_000.0;
/// A habit only watched and not seen for this long is dropped.
const FORGET_DAYS: f64 = 45.0;
const HABITS_SHOWN: usize = 150;
const EARLIER_SHOWN: usize = 120;
/// A habit seen this often on this many days, with nothing offered for it yet, is worth an offer: a few a night.
const OFFER_TIMES: i64 = 5;
const OFFER_DAYS: usize = 4;
const OFFERS_ASKED: usize = 3;
/// Bytes of each of these two lists in a prompt.
const LIST_MAX: usize = 15_000;
/// The most one call may hold with everything that was looked up for it, in bytes.
const LOOKED_MAX: usize = ask::PROMPT_MAX + 120_000;
/// Finder calls of one night, over all boards; each has two reviewers behind it at most. After weeks off the rest is read
/// the next night.
const NIGHT_PARTS: usize = 12;
/// Days of records opened at once when a board has a lot to catch up on.
const WINDOW_DAYS: f64 = 7.0;
/// Between two looks at how the user worked over the last two weeks, on a board with something new.
const LOOK_BACK_DAYS: f64 = 6.5;
/// Times an AI may look things up before each answer of the normal work: every time costs a call.
const LOOKS: usize = 2;
/// The longest one round of look-ups may take, well past the limits inside it (`lookup.rs`).
pub(super) const LOOK_MAX: std::time::Duration = std::time::Duration::from_secs(180);
const LOOK_WHEN: &str = "Look something up only when it can change your answer: whether something is there already, what a file says now, how a ticket ended. Often you need nothing.";
/// The answers of a night are kept this long.
const NIGHTS_DAYS: f64 = 90.0;

/// Why a night, or a board's part of it, didn't work: a code and one plain sentence.
pub(super) type Bad = (&'static str, String);

/// Whether a restart that is wanted goes before a night that is due. `hold_in`: ms until it holds new work (None: no restart
/// is wanted); `held`: it does so already; `others`: the work that holds it back now. With nothing else active the restart
/// comes within a second.
fn restart_first(hold_in: Option<f64>, held: bool, others: usize) -> bool {
    held || hold_in.is_some_and(|ms| ms < NIGHT_ROOM_MS || others == 0)
}

/// Whether a night's line is left from a start that failed before it saved the next time and couldn't take the line out
/// again: a night that began moved that time past its own start, so one from after the time that is still `due` never did.
fn never_began(night: &Value, due: Option<f64>) -> bool {
    s(night, "state") == "running" && due.zip(value_ms(night.get("at"))).is_some_and(|(due, at)| at >= due)
}

fn failed(e: impl std::fmt::Display) -> Bad {
    eprintln!("[dreaming] {e}");
    ("failed", "Something on the board went wrong while it read or saved the records.".into())
}

/// What the night took so far.
#[derive(Default)]
pub(super) struct Took {
    pub ai: Option<String>,
    pub claude: bool,
    pub cost: f64,
    messages: usize,
    boards: usize,
    parts: usize,
    /// There is more to read than one night does.
    more: bool,
    /// What was looked up since the last answers were saved.
    pub looked: Vec<String>,
}

/// What the night did for Suggested work.
#[derive(Default)]
struct Ideas {
    took: Took,
    boards: usize,
    offered: usize,
    bad: Option<Bad>,
}

/// Whose records an AI works on, and where it may look things up.
pub(super) struct Desk {
    pub board: String,
    pub place: Place,
    /// May also look up what tickets wrote in their reports (`lookup.rs`, `REPORTS`).
    pub reports: bool,
    /// A look-up that never came back (a drive that is gone): nothing more is looked up for this board tonight.
    pub stuck: AtomicBool,
}

impl Dreaming {
    pub(super) fn desk(&self, board: &str) -> Desk {
        Desk { board: board.into(), place: self.place(board), reports: false, stuck: AtomicBool::new(false) }
    }
}

/// How far a night is with one board.
struct Work {
    desk: Option<Arc<Desk>>,
    slug: String,
    on_at: f64,
    /// Read up to here; None before the first look.
    from: Option<f64>,
    until: f64,
    /// Read from the records already, up to `gathered`, but not shown to an AI yet.
    new: New,
    gathered: f64,
    counted: bool,
    /// Whether it was decided already if this night looks back.
    looked: bool,
}

/// Where a part stands: the time it reads, where the board's place goes after it, and the searches left out of it.
struct Here {
    from: f64,
    until: f64,
    place: f64,
    left: usize,
    ways: Ways,
    /// This part was the look back, also when there was nothing before.
    looked_back: bool,
}

impl Dreaming {
    /// Starts the clock. A night that a stop cut off is marked first.
    pub fn start(self: &Arc<Self>) {
        let me = self.clone();
        let weak = Arc::downgrade(self);
        self.d.runs.on_restart_busy(Arc::new(move || weak.upgrade().filter(|d| d.running.lock().is_some()).map(|_| vec![DREAMING.to_string()]).unwrap_or_default()));
        let task = tokio::spawn(async move {
            let d = me.clone();
            let _ = tokio::task::spawn_blocking(move || {
                d.mark_stopped();
                d.watch_answers();
                // What was agreed before the stop is finished now, not at the next night: the user may change things until then.
                if let Err(e) = d.finish_journal() {
                    eprintln!("[dreaming] {e}");
                }
            })
            .await;
            let mut tick = tokio::time::interval(std::time::Duration::from_millis(crate::schedules::tick_ms().unwrap_or(30_000)));
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            let mut told = None;
            loop {
                tick.tick().await;
                let look = |d: Arc<Dreaming>| async move { tokio::task::spawn_blocking(move || d.files.settings().ok().and_then(|set| d.waiting(&set))).await.unwrap_or(None) };
                let mut waits = look(me.clone()).await;
                if matches!(waits, Some("soon" | "failed")) {
                    let bad = match me.begin().await {
                        // Held back or running after all: no failure.
                        Ok(()) | Err((409, _)) => false,
                        Err((_, e)) => {
                            eprintln!("[dreaming] the night couldn't start: {e}");
                            true
                        }
                    };
                    me.failed.store(bad, Ordering::SeqCst);
                    waits = look(me.clone()).await;
                }
                // The page shows why a due night isn't running.
                if waits != told {
                    told = waits;
                    me.emit(None);
                }
            }
        });
        let abort = task.abort_handle();
        self.d.core.on_stop("dreaming", move || abort.abort());
    }

    /// Why a night that is due isn't running, None when none is due or one runs: `restart` (a restart goes first, and the
    /// night starts right after it), `failed` (the last try to start it failed) or `soon` (it starts at the clock's next look).
    pub(crate) fn waiting(&self, set: &Value) -> Option<&'static str> {
        // Let go of before the work is counted: that asks for this lock too.
        let running = self.running.lock().is_some();
        let on = store::any_on(set);
        let now = now_ms();
        if running || !on || value_ms(set.get("nextAt")).is_none_or(|t| t > now) {
            return None;
        }
        let runs = &self.d.runs;
        if restart_first(runs.restart_hold_at().map(|t| t - now), runs.restart_pending(), runs.active_work()) {
            return Some("restart");
        }
        Some(if self.failed.load(Ordering::SeqCst) { "failed" } else { "soon" })
    }

    /// A night still marked running when the board starts was cut off by a stop.
    fn mark_stopped(&self) {
        let _l = self.lock.lock();
        let Some(date) = self.files.dates().pop() else { return };
        let cut = |d: &Value| list(d, "nights").last().is_some_and(|n| s(n, "state") == "running");
        if !self.files.day(&date).ok().flatten().is_some_and(|d| cut(&d)) {
            return;
        }
        let r = self.files.day_change(&date, |d| {
            if let Some(n) = d["nights"].as_array_mut().and_then(|l| l.last_mut()) {
                n["state"] = "failed".into();
                n["endedAt"] = iso(now_ms()).into();
                n["error"] = json!({ "code": "stopped", "text": STOPPED_REASON });
            }
        });
        if let Err(e) = r {
            eprintln!("[dreaming] {e}");
        }
    }

    /// Starts a night now, in the background. Err when one runs, a restart holds new work or no board is on.
    pub async fn begin(self: &Arc<Self>) -> Result<(), Fail> {
        let now = now_ms();
        let run = Running { at: iso(now), date: day_key(now), step: "reading" };
        {
            let mut r = self.running.lock();
            if r.is_some() {
                return Err((409, "A night is running already.".into()));
            }
            *r = Some(run.clone());
        }
        // Looked at after the night counts as work: a restart either sees it and waits, or is seen here.
        if self.d.runs.restart_pending() {
            *self.running.lock() = None;
            return Err((409, "The board restarts in a moment. Try again after that.".into()));
        }
        let d = self.clone();
        let (r2, first) = (run.clone(), tokio::task::spawn_blocking(move || d.open_night(&run, now)).await);
        match first.unwrap_or_else(|e| Err((500, e.to_string()))) {
            Err(e) => {
                *self.running.lock() = None;
                Err(e)
            }
            Ok(boards) => {
                self.emit(Some(&r2.date));
                let d = self.clone();
                tokio::spawn(async move {
                    // A panic must not leave the night running for good.
                    let (d2, r3) = (d.clone(), r2.clone());
                    if let Err(e) = tokio::spawn(async move { d2.night(r3, boards).await }).await {
                        eprintln!("[dreaming] the night broke off: {e}");
                        let (d2, r3) = (d.clone(), r2.clone());
                        let _ = tokio::task::spawn_blocking(move || d2.close_night(&r3, &Took::default(), None, Some(failed("see the line above")), false)).await;
                    }
                    *d.running.lock() = None;
                    d.emit(Some(&r2.date));
                });
                Ok(())
            }
        }
    }

    /// The night's line in its day, then the next time: a night that can't save its day stays due. The switched-on boards, in
    /// the user's order.
    fn open_night(&self, run: &Running, now: f64) -> Result<Vec<(String, f64)>, Fail> {
        let _l = self.lock.lock();
        let e500 = |e: String| (500, e);
        let set = self.files.settings().map_err(e500)?;
        let on: Vec<(String, f64)> = self.boards().into_iter().filter_map(|(slug, _)| value_ms(set["boards"].get(&slug)).map(|t| (slug, t))).collect();
        if !store::any_on(&set) {
            return Err((400, "Switch a board on first.".into()));
        }
        let due = value_ms(set.get("nextAt")).filter(|t| *t <= now);
        let before = self.files.day(&run.date).map_err(e500)?;
        self.files.day_change(&run.date, |d| {
            if !d["read"].is_array() {
                d["read"] = json!([]);
            }
            if let Some(l) = d["read"].as_array_mut() {
                for (b, _) in on.iter().filter(|(b, _)| !l.contains(&b.as_str().into())).collect::<Vec<_>>() {
                    l.push(b.as_str().into());
                }
            }
            if let Some(l) = d["nights"].as_array_mut() {
                l.retain(|n| !never_began(n, due));
                l.push(json!({ "at": run.at, "endedAt": null, "state": "running", "error": null, "messages": 0, "boardsRead": 0, "weekPercent": null, "costUsd": null }));
            }
        }).map_err(e500)?;
        let next = self.files.settings_change(|v| {
            // A time that has passed is used up by this night; one still to come stays.
            if value_ms(v.get("nextAt")).is_none_or(|t| t <= now) {
                v["nextAt"] = store::next_at(s(v, "at"), now).map(|t| iso(t).into()).unwrap_or(Value::Null);
            }
        });
        if let Err(e) = next {
            // The day as it was. Should that fail too, `never_began` clears the line at the next try.
            let name = format!("days/{}.json", run.date);
            match before {
                Some(d) => self.files.save(&name, &d).unwrap_or_else(|e| eprintln!("[dreaming] {e}")),
                None => self.files.remove(&name),
            }
            return Err(e500(e));
        }
        self.files.old_nights_go(&day_key(now - NIGHTS_DAYS * DAY_MS));
        Ok(on)
    }

    fn step(&self, run: &Running, step: &'static str) {
        if let Some(r) = self.running.lock().as_mut() {
            if r.step == step {
                return;
            }
            r.step = step;
        }
        self.emit(Some(&run.date));
    }

    pub(super) async fn off<T: Send + 'static>(self: &Arc<Self>, f: impl FnOnce(&Dreaming) -> Result<T, String> + Send + 'static) -> Result<T, Bad> {
        let d = self.clone();
        tokio::task::spawn_blocking(move || f(&d)).await.map_err(failed)?.map_err(failed)
    }

    /// What an answer asked for. The limits inside `look_up` hold between two files; one read that hangs is left behind.
    async fn looked_up(self: &Arc<Self>, desk: &Arc<Desk>, l: Vec<Value>) -> Result<String, Bad> {
        const NOT: &str = "Nothing could be looked up: reading the project took too long.";
        if desk.stuck.load(Ordering::Relaxed) {
            return Ok(NOT.into());
        }
        let on = desk.clone();
        match tokio::time::timeout(LOOK_MAX, self.off(move |d| Ok(d.look_up(&on.board, &on.place, on.reports, &l)))).await {
            Ok(r) => r,
            Err(_) => {
                desk.stuck.store(true, Ordering::Relaxed);
                Ok(NOT.into())
            }
        }
    }

    async fn night(self: &Arc<Self>, run: Running, boards: Vec<(String, f64)>) {
        let mut took = Took::default();
        let (mut bad, mut any): (Option<Bad>, bool) = (None, false);
        match self.off(|d| { let r = d.finish_journal(); d.offers_now()?; r }).await {
            Ok(_) => {
                // One part of each board in turn, so one with weeks to catch up on doesn't keep the others waiting.
                let mut work: std::collections::VecDeque<Work> = boards.into_iter().map(|(slug, on_at)| Work { desk: None, slug, on_at, from: None, until: now_ms() - SETTLE_MS, new: New::default(), gathered: 0.0, counted: false, looked: false }).collect();
                while let Some(mut w) = work.pop_front() {
                    match self.board(&run, &mut w, &mut took).await {
                        Ok((did, left)) => {
                            any |= did;
                            if left {
                                work.push_back(w);
                            }
                        }
                        Err((code, text)) => {
                            let stop = matches!(code, "limit" | "no_ai");
                            bad = Some((code, text));
                            // The other boards would meet the same limit; anything else is this board's own.
                            if stop {
                                break;
                            }
                        }
                    }
                    let cut_soon = self.d.runs.restart_hold_at().is_some_and(|t| t - now_ms() < PART_ROOM_MS);
                    if (took.parts >= NIGHT_PARTS || cut_soon) && !work.is_empty() {
                        took.more = true;
                        break;
                    }
                }
            }
            Err(e) => bad = Some(e),
        }
        // After the normal work of every board, with an account of its own.
        let ideas = if bad.as_ref().is_some_and(|b| matches!(b.0, "limit" | "no_ai")) { None } else { self.suggest_all(&run).await };
        let d = self.clone();
        let _ = tokio::task::spawn_blocking(move || d.close_night(&run, &took, ideas, bad, any)).await;
    }

    /// Suggested work on every board it is on for. None: on no board, or there was no time for it tonight.
    async fn suggest_all(self: &Arc<Self>, run: &Running) -> Option<Ideas> {
        let set = self.off(|d| d.files.settings()).await.ok()?;
        let boards: Vec<String> = self.off(|d| Ok(d.boards())).await.ok()?.into_iter().map(|b| b.0).filter(|b| set["suggest"][b].is_string()).collect();
        let mut out = Ideas::default();
        for slug in boards {
            if self.d.runs.restart_hold_at().is_some_and(|t| t - now_ms() < PART_ROOM_MS) {
                break;
            }
            self.step(run, "suggesting");
            out.boards += 1;
            // What the usage limit or a failure stops is looked at again the next night.
            match self.suggest(&slug, now_ms() - SETTLE_MS, (&run.date, &run.at), &mut out.took).await {
                Ok(n) => out.offered += n,
                Err((code, text)) => {
                    out.bad = Some((code, text));
                    if matches!(code, "limit" | "no_ai") {
                        break;
                    }
                }
            }
        }
        (out.boards > 0).then_some(out)
    }

    fn close_night(&self, run: &Running, took: &Took, ideas: Option<Ideas>, bad: Option<Bad>, any: bool) {
        let _l = self.lock.lock();
        let now = now_ms();
        let used = took.ai.is_some();
        let price = |t: &Took| {
            let cost = (t.ai.is_some() && t.claude).then_some((t.cost * 10_000.0).round() / 10_000.0);
            let week = cost.and_then(|c| self.d.extras.plan.usd_to_plan(c, now)["claude"]["week"].as_f64()).map(|w| (w * 10.0).round() / 10.0);
            (week, cost)
        };
        let (week, cost) = price(took);
        let ideas = ideas.map(|i| {
            let (week, cost) = price(&i.took);
            json!({ "boards": i.boards, "offered": i.offered, "error": i.bad.map(|(c, t)| json!({ "code": c, "text": t })), "ai": i.took.ai, "weekPercent": week, "costUsd": cost })
        });
        let state = if bad.is_some() { "failed" } else if any { "done" } else if used { "nothing" } else { "idle" };
        let r = self.files.day_change(&run.date, |d| {
            for n in d["nights"].as_array_mut().into_iter().flatten().filter(|n| s(n, "at") == run.at) {
                *n = json!({
                    "at": run.at, "endedAt": iso(now), "state": state, "error": bad.as_ref().map(|(c, t)| json!({ "code": c, "text": t })),
                    "messages": took.messages, "boardsRead": took.boards, "weekPercent": week, "costUsd": cost,
                });
                if took.more {
                    n["more"] = true.into();
                }
                if let Some(i) = &ideas {
                    n["suggestions"] = i.clone();
                }
            }
        });
        let i = ideas.unwrap_or_default();
        let line = json!({ "at": run.at, "ai": took.ai, "weekPercent": week, "costUsd": cost, "suggestions": if i["ai"].is_string() { json!({ "ai": i["ai"], "weekPercent": i["weekPercent"], "costUsd": i["costUsd"] }) } else { Value::Null } });
        let r2 = if used || i["ai"].is_string() { self.files.settings_change(|v| Files::night_took(v, line)) } else { Ok(()) };
        for e in [r.err(), r2.err()].into_iter().flatten() {
            eprintln!("[dreaming] {e}");
        }
    }

    /// One AI answer, asked again once when it failed for a passing reason or can't be read.
    /// Up to `looks` times it may look things up first (`lookup.rs`); each time is a call of its own.
    pub(super) async fn ask<T>(self: &Arc<Self>, desk: &Arc<Desk>, system: &str, prompt: &str, looks: usize, took: &parking_lot::Mutex<&mut Took>, read: impl Fn(&str) -> Option<T>) -> Result<(T, String), Bad> {
        let board = desk.board.as_str();
        let (mut more, mut left, mut tries): (Vec<String>, usize, usize) = (Vec::new(), looks, 2);
        let mut last = ("failed", "The AI's answer couldn't be read.".to_string());
        // No key goes to the AI, wherever it stands: a message, a run's command, a file.
        let whole = prompt.to_string();
        let prompt = self.off(move |d| Ok((d.d.mask)(&whole))).await?;
        while tries > 0 {
            let input = SideCallInput { prompt: prompt.clone(), more: more.clone(), system: system.into(), model: Some("sonnet".into()), timeout_ms: Some(CALL_MS), board: Some(board.into()), job: Some(SMALL), ..Default::default() };
            let (ai, off) = self.off({ let b = board.to_string(); move |d| Ok(d.ai_of(&b)) }).await?;
            if let Some(why) = off {
                eprintln!("[dreaming] {board}: {why}");
                return Err(("no_ai", "No teammate can do this job right now.".into()));
            }
            let name = provider::provider_name(ai);
            match (self.d.side)(input).await {
                SideCallResult::Ok { text, cost_usd, .. } => {
                    {
                        let mut t = took.lock();
                        (t.ai, t.claude) = (Some(name.into()), ai == provider::CLAUDE);
                        t.cost += cost_usd;
                    }
                    if left > 0 && let Some(l) = lookup::wanted(&text) {
                        left -= 1;
                        took.lock().looked.extend(l.iter().map(|q| read::clip(&(self.d.mask_files)(&one_line(&q.to_string())), 200)));
                        let found = self.looked_up(desk, l).await?;
                        let so_far = prompt.len() + more.iter().map(String::len).sum::<usize>() + found.len();
                        if desk.stuck.load(Ordering::Relaxed) || so_far + lookup::ROUND_MAX > LOOKED_MAX {
                            left = 0;
                        }
                        more.push(lookup::found(&found, left));
                        continue;
                    }
                    if let Some(v) = read(&text) {
                        return Ok((v, text));
                    }
                    tries -= 1;
                    eprintln!("[dreaming] {board}: an answer that can't be read: {}", read::clip(&one_line(&text), 300));
                    last = ("failed", "The AI's answer couldn't be read.".into());
                }
                SideCallResult::Err { error, cost_usd } => {
                    tries -= 1;
                    took.lock().cost += cost_usd.unwrap_or(0.0);
                    eprintln!("[dreaming] {board}: {error}");
                    if is_limit_text(&error) {
                        return Err(("limit", format!("{name} reached its usage limit.")));
                    }
                    if error.contains("can't do this job") {
                        return Err(("no_ai", format!("{name} can't do this job.")));
                    }
                    last = ("failed", format!("{name} didn't answer."));
                }
            }
        }
        Err(last)
    }

    /// The AI that does the board's small jobs, and why nobody can when that is so (the rules of `extras::side_caller`).
    fn ai_of(&self, board: &str) -> (&'static str, Option<String>) {
        match self.d.team.job_run(Some(board), SMALL) {
            JobRun::On(seat) => (seat.ai, None),
            JobRun::Off(why) => (provider::CLAUDE, Some(why)),
            JobRun::Settings => {
                let p = self.data().profile(board).map(|p| p.record.0);
                let ai = provider::board_pick(p.as_ref(), provider::HELPER_AI);
                (ai, provider::pick_refusal(provider::HELPER_AI, ai))
            }
        }
    }

    /// The next part of one board: whether it changed, offered, noticed or turned down something, and whether there is more.
    async fn board(self: &Arc<Self>, run: &Running, w: &mut Work, took: &mut Took) -> Result<(bool, bool), Bad> {
        self.step(run, "reading");
        let (b, on_at, until) = (w.slug.clone(), w.on_at, w.until);
        let mut from = match w.from {
            Some(t) => t,
            // The day before the switch, or where the last good night ended.
            None => self.off(move |d| Ok(value_ms(d.files.load(&format!("place/{b}.json"))?.get("since")).unwrap_or(0.0).max(on_at - DAY_MS))).await?,
        };
        let mut days = WINDOW_DAYS;
        loop {
            w.from = Some(from);
            if from >= until {
                return Ok((false, false));
            }
            if w.new.is_empty() && w.gathered <= from {
                let (b, end) = (w.slug.clone(), until.min(from + days * DAY_MS));
                w.new = self.off(move |d| Ok(read::gather(&d.data(), &d.d.core.index, &b, from, end))).await?;
                w.gathered = end;
                // Nothing in these days: a longer look costs the same.
                days *= 4.0;
            }
            let (part, end) = read::next_part(&mut w.new, w.gathered);
            let (groups, left) = read::groups(&part);
            let messages = part.said.len();
            if messages == 0 && groups.is_empty() {
                let b = w.slug.clone();
                self.off(move |d| d.save_place(&b, end, None)).await?;
                from = end;
                continue;
            }
            let (mut ways, mut looked_back) = (Ways::default(), false);
            if !std::mem::replace(&mut w.looked, true) {
                let b = w.slug.clone();
                let found = self.off(move |d| {
                    let last = value_ms(d.files.load(&format!("place/{b}.json"))?.get("lookedBack")).unwrap_or(0.0);
                    if until - last < LOOK_BACK_DAYS * DAY_MS {
                        return Ok(None);
                    }
                    Ok(Some(read::ways(read::gather(&d.data(), &d.d.core.index, &b, from - read::WAYS_DAYS * DAY_MS, from).said)))
                }).await?;
                looked_back = found.is_some();
                ways = found.unwrap_or_default();
            }
            let mut shares = ask::shares(groups);
            if shares.is_empty() {
                shares.push(Vec::new());
            }
            // Troubles that don't fit beside the messages get a call of their own; the place moves on after the last.
            let (n, mut did, none) = (shares.len(), false, New::default());
            for (i, groups) in shares.into_iter().enumerate() {
                let here = Here { from, until: end, place: if i + 1 == n { end } else { from }, left: if i == 0 { left } else { 0 }, ways: std::mem::take(&mut ways), looked_back };
                let desk = match &w.desk {
                    Some(d) => d.clone(),
                    None => {
                        let b = w.slug.clone();
                        w.desk.insert(Arc::new(self.off(move |d| Ok(d.desk(&b))).await?)).clone()
                    }
                };
                did |= self.part(run, &desk, if i == 0 { &part } else { &none }, groups, here, took).await?;
                took.parts += 1;
            }
            took.messages += messages;
            if !w.counted {
                took.boards += 1;
                w.counted = true;
            }
            w.from = Some(end);
            return Ok((did, end < until));
        }
    }

    async fn part(self: &Arc<Self>, run: &Running, desk: &Arc<Desk>, part: &New, groups: Vec<read::Group>, at: Here, took: &mut Took) -> Result<bool, Bad> {
        self.step(run, "reading");
        let slug = desk.board.as_str();
        let b = slug.to_string();
        // A quiet night gets a shorter list of what is known: that list is most of its cost.
        let new = part.said.iter().map(|m| m.own.len().min(read::SHOWN) + 100).sum::<usize>() + 1_500 * groups.len();
        let room = (35_000 + 4 * new).min(known::LIST - if at.ways.list.is_empty() { 0 } else { read::WAYS_MAX });
        let today = run.date.clone();
        let (known, list, habits, due, kept, earlier, offers) = self.off(move |d| {
            let offers = d.files.load("offers.json")?.as_array().cloned().unwrap_or_default();
            let (earlier, offers) = earlier_list(&offers, &b);
            let known = d.known(&b)?;
            let list = known.list(room);
            let all = d.habits()?;
            let kept = all["boards"][&b].clone();
            let due = due(&kept, &today);
            let mut now = String::new();
            for id in &due {
                now += &habit_line(id, &kept[id]);
                now.extend(d.sightings(&b, &kept[id]).iter().rev().take(5).rev().map(|(day, words)| format!("  {day}: {}\n", read::clip(&one_line(words), 160))));
            }
            let habits = habit_list(&all, &b, LIST_MAX.saturating_sub(now.len()));
            Ok((known, list, if due.is_empty() { habits } else { format!("{habits}\nOFFER NOW\n{now}") }, due, kept, earlier, offers))
        }).await?;
        let (list, cut) = list;
        let p = Part { said: &part.said, groups: &groups, ways: &at.ways, habits: &kept };
        let took = parking_lot::Mutex::new(took);
        let date = run.date.clone();
        let prompt = ask::find_prompt(slug, &p, known.shared, &list, &habits, &earlier, at.left);
        let (mut found, finder) = self.ask(desk, &with_looks(&ask::FIND_SYSTEM), &prompt, LOOKS, &took, |t| ask::parse(t, &p, &known, slug, &date)).await?;

        // What the board can tell by itself, before anyone reviews it.
        let mut turned: Vec<Value> = found.refused.iter().map(|(t, why)| turned(t, why, "board")).collect();
        let habit_of = &found.habit_of;
        let mut one_each = std::collections::HashSet::new();
        let mut once = |x: &Proposal, id: &String| offered(x, &kept[id]).or_else(|| (!x.newer && !one_each.insert(id.clone())).then_some(OFFERED));
        found.proposals.retain(|x| match said_no(x, &offers).or_else(|| once(x, habit_of.get(&x.id)?)) {
            Some(why) => {
                turned.push(turned_of(x, why, "board"));
                false
            }
            None => true,
        });
        let mut proposals = found.proposals;
        let (b2, mut asked, desk2) = (slug.to_string(), proposals.clone(), desk.clone());
        let known = Arc::new(known);
        let k2 = known.clone();
        let shown: Vec<Value> = proposals.iter().map(|x| found.habit_of.get(&x.id).map_or(Value::Null, |id| kept[id]["seen"].clone())).collect();
        let there = self.off(move |d| {
            for (x, seen) in asked.iter_mut().zip(shown).filter(|(x, _)| x.sources.is_empty()) {
                x.sources = d.where_seen(&b2, &seen);
            }
            let there = d.there(&b2, &desk2.place, &k2, &mut asked);
            Ok((asked, there))
        }).await?;
        proposals = there.0;
        let there = there.1;

        let answers: Vec<String> = proposals.iter().filter_map(|x| found.habit_of.get(&x.id).cloned()).collect();
        let (b2, kept2) = (slug.to_string(), kept.clone());
        let words = self.off(move |d| Ok(answers.into_iter().map(|id| (d.sightings(&b2, &kept2[&id]), id)).collect::<Vec<_>>())).await?;
        let notes: Notes = proposals.iter().filter_map(|x| {
            let id = found.habit_of.get(&x.id)?;
            let earlier = words.iter().find(|w| w.1 == *id).map_or(&[][..], |w| &w.0);
            (kept[id].is_object() || found.habits.iter().any(|h| h.id == *id)).then(|| (x.id.clone(), ask::habit_note(id, &p, &found.habits, earlier)))
        }).collect();

        let (mut proof, mut help): ((Vec<Verdict>, Vec<String>), (Vec<Verdict>, Vec<String>)) = Default::default();
        let mut seen = Vec::new();
        if !proposals.is_empty() || !found.habits.is_empty() {
            self.step(run, "reviewing");
            let (x, h) = (&proposals, &found.habits);
            // One call each; more only when it is too much for one prompt.
            let all = ask::proof_prompt(x, h, &p, &known, &notes).len() <= ask::PROMPT_MAX;
            let proofs: Vec<(Range<usize>, Range<usize>)> = if all {
                vec![(0..x.len(), 0..h.len())]
            } else {
                let l = ask::pieces(x.len(), &|r| ask::proof_prompt(&x[r], &[], &p, &known, &notes).len()).into_iter().map(|r| (r, 0..0));
                l.chain(ask::pieces(h.len(), &|r| ask::proof_prompt(&[], &h[r], &p, &known, &notes).len()).into_iter().map(|r| (0..0, r))).collect()
            };
            let helps = ask::pieces(x.len(), &|r| ask::help_prompt(&x[r.clone()], &known, &there[r], &earlier, &notes).len());
            let prove = async {
                let mut out = (Vec::new(), Vec::new());
                for (r, hr) in proofs {
                    let (v, text) = self.ask(desk, &with_looks(&ask::PROOF_SYSTEM), &ask::proof_prompt(&x[r.clone()], &h[hr], &p, &known, &notes), LOOKS, &took, |t| ask::verdicts(t, r.len())).await?;
                    out.0.extend(v);
                    out.1.push(text);
                }
                Ok::<_, Bad>(out)
            };
            let helped = async {
                let mut out = (Vec::new(), Vec::new());
                for r in helps {
                    let (v, text) = self.ask(desk, &with_looks(&ask::HELP_SYSTEM), &ask::help_prompt(&x[r.clone()], &known, &there[r.clone()], &earlier, &notes), LOOKS, &took, |t| ask::verdicts(t, r.len())).await?;
                    out.0.extend(v);
                    out.1.push(text);
                }
                Ok::<_, Bad>(out)
            };
            let (a, b) = tokio::join!(prove, helped);
            (proof, help) = (a?, b?);
            seen = proof.1.iter().flat_map(|t| ask::seen_habits(t, h)).collect();
        }
        let (mut agreed, mut refused) = (Vec::new(), Vec::new());
        for (i, x) in proposals.iter().enumerate() {
            match judge(x, &proof.0[i], &help.0[i], &offers) {
                Ok(()) => agreed.push(x.clone()),
                Err((by, why)) => {
                    // A reviewer that said nothing about it is no answer.
                    if [&proof.0[i], &help.0[i]].iter().any(|v| matches!(v, Some((false, ..)))) {
                        refused.extend(found.habit_of.get(&x.id).cloned());
                    }
                    turned.push(turned_of(x, &why, by));
                }
            }
        }

        self.step(run, "changing");
        let did = !(agreed.is_empty() && turned.is_empty() && seen.is_empty());
        let habits: Vec<Value> = seen.iter().map(|h: &Habit| {
            let seen: Vec<Value> = h.said(&p).iter().map(|m| json!({ "day": day_key(m.at), "ref": format!("{slug}/{}", m.from.ticket.as_deref().unwrap_or(&m.from.title)), "new": m.new_ticket, "at": iso(m.at), "words": (self.d.mask)(&read::clip(&one_line(&m.own), 160)) })).collect();
            json!({ "id": h.id, "name": h.name, "seen": seen })
        }).collect();
        let journal = json!({
            "date": run.date, "board": slug, "until": iso(at.place), "shared": known.shared, "todo": agreed, "turned": turned,
            "habits": habits, "habitOf": found.habit_of, "asked": due, "refused": refused, "lookedBack": at.looked_back.then(|| iso(at.until)),
        });
        let answers = json!({
            "board": slug, "from": iso(at.from), "until": iso(at.until), "messages": part.said.len(), "notShown": { "known": cut, "searches": at.left }, "daysBefore": at.ways.list.len(), "lookedUp": std::mem::take(&mut took.lock().looked), "proposals": proposals, "turnedDown": turned, "agreed": agreed.iter().map(|x| &x.id).collect::<Vec<_>>(),
            "answers": { "finder": finder, "proof": proof.1.join("\n\n"), "help": help.1.join("\n\n") },
        });
        let (date, night) = (run.date.clone(), run.at.clone());
        self.off(move |d| {
            d.save_answers(&date, &night, answers)?;
            d.files.save("journal.json", &journal)?;
            d.finish_journal()
        }).await?;
        self.emit(Some(&run.date));
        Ok(did)
    }

    /// Both reviewers' answers, kept beside the day: one file per night.
    pub(super) fn save_answers(&self, date: &str, at: &str, part: Value) -> Result<(), String> {
        let day = self.files.day(date)?.unwrap_or(Value::Null);
        let n = list(&day, "nights").iter().position(|x| s(x, "at") == at).unwrap_or(0) + 1;
        let name = format!("nights/{date}-{n}.json");
        let mut v = self.files.load(&name)?;
        if !v.is_object() {
            v = json!({ "at": at, "parts": [] });
        }
        if let Some(l) = v["parts"].as_array_mut() {
            l.push(part);
        }
        self.files.save(&name, &v)
    }

    fn save_place(&self, board: &str, until: f64, looked_back: Option<&str>) -> Result<(), String> {
        let name = format!("place/{board}.json");
        let last = self.files.load(&name)?["lookedBack"].clone();
        self.files.save(&name, &json!({ "since": iso(until), "lookedBack": looked_back.map_or(last, Value::from) }))
    }

    /// The tickets where a habit showed last, for a proposal whose proof is the count from before.
    fn where_seen(&self, board: &str, seen: &Value) -> Vec<Value> {
        let mut ids: Vec<&str> = Vec::new();
        for id in seen.as_array().into_iter().flatten().rev().filter_map(|m| Some(s(m, "ref").split_once('/')?.1)) {
            if !ids.contains(&id) && ids.len() < 5 {
                ids.push(id);
            }
        }
        ids.into_iter().filter_map(|id| self.d.core.index.ticket(board, id)).map(|t| json!({ "slug": board, "ticketId": t.id, "title": t.title })).collect()
    }

    /// The last sightings of a habit with their words: kept with it, or read from the ticket's log (the first list had none).
    fn sightings(&self, board: &str, habit: &Value) -> Vec<(String, String)> {
        let dir = self.data();
        list(habit, "seen").iter().rev().take(10).filter_map(|m| {
            let id = s(m, "ref").split_once('/').map_or("", |r| r.1);
            let ticket = self.d.core.index.ticket(board, id);
            let words = Some(s(m, "words").to_string()).filter(|w| !w.is_empty())
                .or_else(|| ticket.as_ref().filter(|_| m["new"] == true).map(|t| t.title.clone()))
                .or_else(|| read::words_at(&dir, board, &ticket.as_ref()?.id, value_ms(m.get("at"))?))?;
            Some((format!("{}{}", s(m, "day"), if m["new"] == true { " NEW TICKET" } else { "" }), words))
        }).collect::<Vec<_>>().into_iter().rev().collect()
    }

    /// Does what was agreed and written down, then moves the place on. A stop can come at any moment: what is noted in the
    /// day is done, and `apply` finishes a step that was only begun.
    fn finish_journal(&self) -> Result<(), String> {
        let _f = self.finishing.lock();
        let j = self.files.load("journal.json")?;
        if !j.is_object() {
            return Ok(());
        }
        let (date, board, now) = (s(&j, "date").to_string(), s(&j, "board").to_string(), now_ms());
        let shared = j["shared"] == true;
        let here = self.data().profile(&board).is_some();
        let mut offers: Vec<Value> = Vec::new();
        let mut cards: Vec<(String, Option<String>)> = Vec::new();
        for v in list(&j, "todo") {
            let x: Proposal = serde_json::from_value(v.clone()).map_err(|e| e.to_string())?;
            let slot = (!x.all).then_some(board.as_str());
            let habit = j["habitOf"][&x.id].as_str().map(str::to_string);
            let offer = |state: &str, ticket: Option<&str>| json!({ "id": x.id, "board": board, "all": x.all, "at": iso(now), "title": x.title, "key": key_of(&x), "state": state, "ticketId": ticket, "habit": habit });
            let noted = self.files.day(&date)?.and_then(|d| list(&d, "boards").iter().flat_map(|b| list(b, "changes")).find(|c| s(c, "id") == x.id).cloned());
            let done = match noted {
                Some(c) => Done::Change(c),
                None if here => self.apply(&x),
                None => Done::Refused("The board is gone.".into()),
            };
            test_stop(&format!("{} made", x.kind));
            match done {
                Done::Change(c) => {
                    let mut o = offer("made", None);
                    if s(&c["how"], "op") == "make" {
                        o["thing"] = c["how"]["thing"].clone();
                    }
                    self.add_to_day(&date, slot, "changes", shared && !x.all, c)?;
                    offers.push(o);
                    cards.extend(habit.map(|h| (h, None)));
                }
                Done::Ticket(t) => {
                    // Its card is on this board, also when its words are for all of them.
                    offers.push(offer("ticket", t["ticketId"].as_str()));
                    cards.extend(habit.map(|h| (h, t["ticketId"].as_str().map(str::to_string))));
                    self.add_to_day(&date, Some(&board), "tickets", shared, t)?;
                }
                Done::Refused(why) => {
                    self.add_to_day(&date, Some(&board), "turnedDown", shared, turned_of(&x, &why, "board"))?;
                }
            }
            test_stop(&format!("{} noted", x.kind));
        }
        for t in list(&j, "turned") {
            offers.push(json!({ "id": t["id"], "board": board, "all": false, "at": iso(now), "title": t["title"], "key": t["key"], "why": t["why"], "state": "turned_down", "noAt": iso(now) }));
            let mut t = t.clone();
            t.as_object_mut().map(|o| o.shift_remove("key"));
            self.add_to_day(&date, Some(&board), "turnedDown", shared, t)?;
        }
        let noticed = {
            let _l = self.lock.lock();
            self.offers_change(|l| {
                for o in offers {
                    if !l.iter().any(|x| x["id"] == o["id"]) {
                        l.push(o);
                    }
                }
            })?;
            let mut h = self.habits()?;
            let noticed = count_habits(&mut h, &board, list(&j, "habits"), &cards, now);
            let marked = mark_offers(&mut h["boards"][&board], &j);
            if marked || !list(&j, "habits").is_empty() || !cards.is_empty() {
                self.files.save_compact("habits.json", &h)?;
            }
            noticed
        };
        for n in noticed {
            self.add_to_day(&date, Some(&board), "noticed", shared, n)?;
        }
        if let Some(t) = value_ms(j.get("until")).filter(|_| here) {
            self.save_place(&board, t, j["lookedBack"].as_str())?;
        }
        self.files.remove("journal.json");
        // Only after the journal: without it nothing is begun any more.
        self.files.remove(DOING);
        Ok(())
    }

    /// What the user does by hand, by board (`habits_by_board`).
    fn habits(&self) -> Result<Value, String> {
        Ok(habits_by_board(self.files.load("habits.json")?))
    }

    /// Brings the earlier offers up to date with what the user did since: a ticket deleted before it was done, something new they deleted, and what they undid or took out on the Memory page are all a no.
    fn offers_now(&self) -> Result<(), String> {
        let _l = self.lock.lock();
        let now = iso(now_ms());
        let log = memory::changes(&self.data());
        let mut gone: Vec<String> = Vec::new();
        // The last thing each habit got, by board and habit: whether the user took it back.
        let mut last: std::collections::BTreeMap<(String, String), bool> = Default::default();
        self.offers_change(|l| {
            for o in l.iter_mut().filter(|o| o["noAt"].is_null()) {
                if o["ticketId"].is_string() && o["done"] != true {
                    match self.d.core.index.ticket(s(o, "board"), s(o, "ticketId")) {
                        None => {
                            gone.push(s(o, "ticketId").into());
                            (o["noAt"], o["state"]) = (now.clone().into(), "deleted".into());
                        }
                        Some(t) if t.status == "done" => o["done"] = true.into(),
                        _ => {}
                    }
                } else if o["thing"].is_object() {
                    let t = Thing::from_json(&o["thing"]);
                    if matches!(self.text_of(&t), Ok(None)) || (t.kind == "teammate" && self.is_on(&t) == Some(false)) {
                        (o["noAt"], o["state"]) = (now.clone().into(), "deleted".into());
                    }
                }
            }
            for c in &log {
                let (forgot, undone) = (s(c, "kind") == "forgot", c["undoneAt"].is_string());
                let at = if forgot { &c["at"] } else { &c["undoneAt"] };
                let id = format!("m_{}", s(c, "id"));
                if let Some(o) = l.iter_mut().find(|o| s(o, "id") == s(c, "id")) {
                    o["noAt"] = c["undoneAt"].clone();
                } else if forgot == undone {
                    // Put back again, or a change that stands.
                    l.retain(|o| s(o, "id") != id);
                } else if !l.iter().any(|o| s(o, "id") == id) {
                    l.push(json!({ "id": id, "board": c["slug"].as_str().unwrap_or(""), "all": c["slug"].is_null(), "at": at, "title": c["text"], "key": note_key(s(c, "text")), "state": "taken_out", "noAt": at }));
                }
            }
            // Only what was made at once: a ticket is followed by its card (`gone`).
            let made = l.iter().filter(|o| o["habit"].is_string() && s(o, "state") == "made");
            last.extend(made.map(|o| ((s(o, "board").to_string(), s(o, "habit").to_string()), o["noAt"].is_string())));
        })?;
        let mut h = self.habits()?;
        // Undone, or put back with Redo.
        last.retain(|(b, id), no| s(&h["boards"][b][id], "state") == if *no { "built" } else { "turned_down" } && !h["boards"][b][id]["card"].is_string());
        if gone.is_empty() && last.is_empty() {
            return Ok(());
        }
        for ((b, id), no) in last {
            h["boards"][&b][&id]["state"] = if no { "turned_down" } else { "built" }.into();
        }
        for x in h["boards"].as_object_mut().into_iter().flat_map(|b| b.values_mut()).flat_map(|m| m.as_object_mut().into_iter().flat_map(|m| m.values_mut())).filter(|x| s(x, "state") == "suggested") {
            if gone.iter().any(|id| id == s(x, "card")) {
                x["state"] = "turned_down".into();
            }
        }
        self.files.save_compact("habits.json", &h)
    }

    /// What the project's main version and the tickets have about each proposal already. A project file that can't
    /// be changed on its own now is marked for a ticket, so the reviewers see it as one. Before a ticket is offered the other
    /// boards' tickets are looked through too: the same wish may be on another board.
    fn there(&self, board: &str, place: &Place, k: &Known, l: &mut [Proposal]) -> Vec<String> {
        let folder = self.project(board).ok();
        let tickets = self.d.core.index.list(board);
        let others: Vec<String> = self.data().list_profiles().unwrap_or_default().iter().filter_map(|p| p.slug().map(str::to_string)).filter(|b| b != board).collect();
        let mut out = Vec::new();
        for x in l.iter_mut() {
            if x.ticket.is_none()
                && !x.all
                && matches!(x.kind.as_str(), "file" | "skill")
                && let Some(f) = &folder
            {
                let rel = x.thing.as_ref().map(|t| s(t, "id").to_string()).unwrap_or_else(|| format!(".claude/skills/{}/SKILL.md", x.name));
                x.ticket = project::may_write(&f.folder, &rel).and_then(|_| f.way(&rel)).err();
            }
            let mut lines = Vec::new();
            for w in &x.look {
                if !k.no_folder && w.trim().chars().count() > 1 {
                    let found = place.lines(&*self.d.mask_files, std::slice::from_ref(w), None, 6).unwrap_or_default().0;
                    lines.extend(found.into_iter().map(|l| format!("- in the project: {l}")));
                }
                let low = w.to_lowercase();
                let hit = tickets.tickets.iter().rev().filter(|t| t.title.to_lowercase().contains(&low)).take(8);
                lines.extend(hit.map(|t| format!("- ticket, {}: {}", t.status, read::clip(&one_line(&t.title), 120))));
                if x.kind == "ticket" || x.ticket.is_some() {
                    let mut more = Vec::new();
                    for b in &others {
                        let l = self.d.core.index.list(b);
                        more.extend(l.tickets.iter().rev().filter(|t| t.title.to_lowercase().contains(&low)).take(3).map(|t| format!("- ticket on the board {b}, {}: {}", t.status, read::clip(&one_line(&t.title), 120))));
                    }
                    more.truncate(8);
                    lines.extend(more);
                }
            }
            lines.dedup();
            lines.truncate(45);
            out.push(lines.join("\n"));
        }
        out
    }
}

fn with_looks(system: &str) -> String {
    format!("{system}\n\n{}\n{LOOK_WHEN}", lookup::HOW)
}

/// What makes a proposal the same as an earlier one: its new words, or the thing it takes away or switches off.
fn key_of(x: &Proposal) -> String {
    match (&x.after, &x.thing) {
        (Some(a), _) => note_key(a),
        (None, Some(t)) => format!("{} {} {}", x.action, s(t, "kind"), s(t, "id")),
        (None, None) => note_key(x.before.as_deref().unwrap_or(&x.title)),
    }
}

fn turned(title: &str, why: &str, by: &str) -> Value {
    json!({ "id": format!("n_{}", ckanban_core::atomic::new_id()), "title": title, "why": why, "by": by, "key": note_key(title) })
}

fn turned_of(x: &Proposal, why: &str, by: &str) -> Value {
    let id = x.id.strip_prefix("d_").unwrap_or(&x.id);
    json!({ "id": format!("n_{id}"), "title": x.title, "why": why, "by": by, "key": key_of(x) })
}

/// Why a proposal the board knows from before isn't offered again: the user, a reviewer or the board said no, and it has
/// no proof from after that; or it is there already.
fn said_no(x: &Proposal, offers: &[Value]) -> Option<&'static str> {
    let (key, title) = (key_of(x), note_key(&x.title));
    // The user's own no is the reason to name, before a reviewer's.
    let (theirs, ours): (Vec<&Value>, Vec<&Value>) = offers.iter().partition(|o| s(o, "state") != "turned_down");
    let same = theirs.into_iter().chain(ours).filter(|o| s(o, "key") == key || note_key(s(o, "title")) == title || (!x.name.is_empty() && s(o, "key") == note_key(&x.name)));
    same.map(|o| no_again(x, o)).find(Option::is_some).flatten()
}

fn no_again(x: &Proposal, o: &Value) -> Option<&'static str> {
    match value_ms(o.get("noAt")) {
        Some(t) if x.newest > t => None,
        Some(_) if s(o, "state") == "turned_down" => Some("It was turned down before, and nothing new shows that it is needed."),
        Some(_) => Some("You took this back before, and nothing new shows that it is needed."),
        // Made and still there, or a ticket that waits.
        None if s(o, "state") == "ticket" && o["done"] != true => Some("There is a ticket for this already."),
        None => None,
    }
}

/// The habits to make an offer for now: seen on many days, and nothing offered or turned down yet. A few a night, the ones
/// that waited longest first, so one nothing can be done about doesn't hold up the others.
fn due(habits: &Value, today: &str) -> Vec<String> {
    let days = |h: &Value| h["days"].as_object().map_or(0, |d| d.len());
    let all: Vec<(&String, &Value)> = habits.as_object().into_iter().flatten().collect();
    if all.iter().any(|(_, h)| s(h, "asked") == today) {
        return Vec::new();
    }
    let mut l: Vec<_> = all.into_iter().filter(|(_, h)| s(h, "state") == "watching" && h["refused"].is_null() && h["times"].as_i64().unwrap_or(0) >= OFFER_TIMES && days(h) >= OFFER_DAYS).collect();
    l.sort_by_key(|(_, h)| (s(h, "asked").to_string(), std::cmp::Reverse(days(h))));
    l.into_iter().take(OFFERS_ASKED).map(|(id, _)| id.clone()).collect()
}

/// Notes in a board's habits which ones the finder was asked about (`asked`) and which offers the reviewers turned down
/// (`refused`). Whether anything was noted.
fn mark_offers(habits: &mut Value, journal: &Value) -> bool {
    let mut any = false;
    for key in ["asked", "refused"] {
        for id in list(journal, key).iter().filter_map(Value::as_str) {
            if habits[id].is_object() {
                habits[id][key] = journal["date"].clone();
                any = true;
            }
        }
    }
    any
}

const OFFERED: &str = "It was offered to you already.";

/// Why nothing is offered for a habit a second time. A line of the memory may still be made clearer, or follow the user's
/// newer words, for a habit that got something.
fn offered(x: &Proposal, habit: &Value) -> Option<&'static str> {
    let better = x.ticket.is_none() && matches!(x.kind.as_str(), "rule" | "fact") && x.action != "added";
    let by_count = x.proof.iter().all(|q| s(q, "id") == "habit");
    match s(habit, "state") {
        _ if x.newer => None,
        "turned_down" | "leave" => Some("You said no to an offer for this habit."),
        "suggested" | "built" if !better => Some(OFFERED),
        _ if habit["refused"].is_string() && by_count => Some("An offer for this habit was turned down before."),
        _ => None,
    }
}

/// Both reviewers must say yes. Err: who said no, and why.
fn judge(x: &Proposal, proof: &Verdict, help: &Verdict, offers: &[Value]) -> Result<(), (&'static str, String)> {
    let silent = || (false, "The reviewer gave no clear answer about it.".to_string(), None);
    let (p, h) = (proof.clone().unwrap_or_else(silent), help.clone().unwrap_or_else(silent));
    let why = |t: &str| if t.trim().is_empty() { "The reviewer gave no reason.".to_string() } else { t.to_string() };
    match (p.0, h.0) {
        (false, false) => Err(("both", format!("{} {}", why(&p.1), why(&h.1)))),
        (false, true) => Err(("proof", why(&p.1))),
        (true, false) => Err(("help", why(&h.1))),
        (true, true) => {
            let again = h.2.as_deref().and_then(|e| e.trim().strip_prefix('e')).and_then(|n| n.parse::<usize>().ok()).and_then(|n| offers.get(n.checked_sub(1)?));
            match again.and_then(|o| no_again(x, o)) {
                Some(w) => Err(("board", w.into())),
                None => Ok(()),
            }
        }
    }
}

/// The offers of this board, newest first, as the prompts show them (`e1`...), then what was made or taken out for all
/// boards. Another board's ideas stay there: its records may show in them.
fn earlier_list(offers: &[Value], board: &str) -> (String, Vec<Value>) {
    let shared = |o: &Value| o["all"] == true && matches!(s(o, "state"), "made" | "taken_out");
    let l: Vec<Value> = offers.iter().rev().filter(|o| s(o, "board") == board || shared(o)).cloned().collect();
    let line = |(i, o): (usize, &Value)| {
        let state = match (s(o, "state"), o["noAt"].is_string()) {
            ("turned_down", _) => format!("turned down: {}", read::clip(s(o, "why"), 160)),
            ("deleted", _) => "the user deleted it".into(),
            ("taken_out", _) => "the user took it out of the memory".into(),
            (_, true) => "the user undid it".into(),
            ("ticket", _) if o["done"] == true => "became a ticket, which is done".into(),
            ("ticket", _) => "a ticket that is still open".into(),
            _ => "made".into(),
        };
        format!("[e{}] {} {} ({state})\n", i + 1, s(o, "at").get(..10).unwrap_or(""), read::clip(s(o, "title"), 160))
    };
    // The board itself compares with all of them (`said_no`), also the ones that don't fit here.
    (fit(LIST_MAX, l.iter().take(EARLIER_SHOWN).enumerate().map(line)), l)
}

/// As many whole lines as there is room for.
fn fit(room: usize, l: impl Iterator<Item = String>) -> String {
    let mut out = String::new();
    for x in l {
        if out.len() + x.len() > room {
            break;
        }
        out += &x;
    }
    out
}

fn last_day(h: &Value) -> String {
    h["days"].as_object().and_then(|d| d.keys().max().cloned()).unwrap_or_default()
}

/// The habits kept by board: `{boards: {<slug>: {<id>: habit}}}`. The first list had them in one heap, `{habits: {...}}`, with
/// the board only in each sighting; every board gets its own sightings from it, and one seen on a single board keeps its
/// counts as they are.
fn habits_by_board(v: Value) -> Value {
    let mut out = if v["boards"].is_object() { v.clone() } else { json!({ "boards": {} }) };
    if let Some(o) = out.as_object_mut() {
        o.shift_remove("habits");
    }
    for (id, h) in v["habits"].as_object().into_iter().flatten() {
        let board = |m: &Value| s(m, "ref").split('/').next().unwrap_or("").to_string();
        let mut by: std::collections::BTreeMap<String, Vec<Value>> = Default::default();
        for m in list(h, "seen") {
            by.entry(board(m)).or_default().push(m.clone());
        }
        let one = by.len() == 1;
        for (slug, seen) in by.into_iter().filter(|(b, _)| !b.is_empty()) {
            let mut x = h.clone();
            if !one {
                let mut days = json!({});
                for m in &seen {
                    days[s(m, "day")] = json!(days[s(m, "day")].as_i64().unwrap_or(0) + 1);
                }
                (x["times"], x["days"], x["seen"]) = (json!(seen.len()), days, seen.into());
            }
            if !out["boards"][&slug].is_object() {
                out["boards"][&slug] = json!({});
            }
            if out["boards"][&slug][id].is_null() {
                out["boards"][&slug][id] = x;
            }
        }
    }
    out
}

/// The habits seen lately on this board, for its finder: another board's AI may be another company's.
fn habit_list(v: &Value, board: &str, room: usize) -> String {
    let mut l: Vec<(&String, &Value)> = v["boards"][board].as_object().into_iter().flatten().collect();
    l.sort_by_key(|(_, h)| std::cmp::Reverse(last_day(h)));
    fit(room, l.iter().take(HABITS_SHOWN).map(|(id, h)| habit_line(id, h)))
}

fn habit_line(id: &str, h: &Value) -> String {
    let state = match s(h, "state") {
        "suggested" => ", the user has a ticket for it",
        "built" => ", something was made for it",
        "turned_down" | "leave" => ", the user said to leave it",
        _ if h["refused"].is_string() => ", an offer for it was turned down",
        _ => "",
    };
    format!("{id}: {} ({} times on {} days, last {}{state})\n", s(h, "name"), h["times"], h["days"].as_object().map_or(0, |d| d.len()), last_day(h))
}

/// Counts tonight's sightings (each message once, also after a stop) and marks the habits something was made for. The
/// ones only noticed, seen at least twice by now, are the day's "noticed".
fn count_habits(v: &mut Value, board: &str, seen: &[Value], cards: &[(String, Option<String>)], now: f64) -> Vec<Value> {
    if !v["boards"].is_object() {
        *v = json!({ "boards": {} });
    }
    if !v["boards"][board].is_object() {
        v["boards"][board] = json!({});
    }
    let all = v["boards"][board].as_object_mut().expect("set above");
    let mut out = Vec::new();
    for h in seen {
        let x = all.entry(s(h, "id")).or_insert_with(|| json!({ "name": "", "state": "watching", "times": 0, "days": {}, "seen": [] }));
        if s(x, "name").is_empty() {
            x["name"] = h["name"].clone();
        }
        if !x["days"].is_object() {
            x["days"] = json!({});
        }
        if !x["seen"].is_array() {
            x["seen"] = json!([]);
        }
        for m in list(h, "seen") {
            if list(x, "seen").iter().any(|o| o["at"] == m["at"] && o["ref"] == m["ref"]) {
                continue;
            }
            x["times"] = json!(x["times"].as_i64().unwrap_or(0) + 1);
            let day = s(m, "day").to_string();
            x["days"][&day] = json!(x["days"][&day].as_i64().unwrap_or(0) + 1);
            let l = x["seen"].as_array_mut().expect("set above");
            l.push(m.clone());
            let over = l.len().saturating_sub(80);
            l.drain(..over);
        }
    }
    for (id, ticket) in cards {
        if let Some(x) = all.get_mut(id) {
            x["state"] = if ticket.is_some() { "suggested" } else { "built" }.into();
            if let Some(t) = ticket {
                x["card"] = t.as_str().into();
            }
        }
    }
    for h in seen {
        let x = &all[s(h, "id")];
        if s(x, "state") == "watching" && x["times"].as_i64().unwrap_or(0) > 1 {
            out.push(json!({ "id": h["id"], "text": x["name"], "times": x["times"], "days": x["days"].as_object().map_or(0, |d| d.len()) }));
        }
    }
    let old = day_key(now - FORGET_DAYS * DAY_MS);
    all.retain(|_, x| s(x, "state") != "watching" || last_day(x) >= old);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_due_night_waits_only_for_a_restart_that_is_about_to_happen() {
        let hours = |h: f64| Some(h * 3_600_000.0);
        assert!(!restart_first(None, false, 0), "no restart");
        assert!(!restart_first(hours(5.0), false, 2), "other runs hold it back for hours");
        assert!(restart_first(hours(5.0), false, 0), "nothing else is active");
        assert!(restart_first(hours(0.5), false, 2), "it would cut a long night off");
        assert!(restart_first(hours(0.0), true, 2), "new work is held");
        assert!(restart_first(None, true, 2));
    }

    #[test]
    fn only_a_start_that_failed_loses_its_line() {
        let n = |at: f64, state: &str| json!({ "at": iso(at), "state": state });
        assert!(never_began(&n(20.0, "running"), Some(10.0)));
        assert!(!never_began(&n(5.0, "running"), Some(10.0)), "an earlier night");
        assert!(!never_began(&n(20.0, "failed"), Some(10.0)), "a night that a stop cut off");
        assert!(!never_began(&n(20.0, "running"), None), "Run now, with no night due");
    }

    #[test]
    fn both_must_agree() {
        let yes: Verdict = Some((true, "Y.".into(), None));
        let no: Verdict = Some((false, "N.".into(), None));
        let x = Proposal { newest: 10.0, ..Default::default() };
        assert!(judge(&x, &yes, &yes, &[]).is_ok());
        assert_eq!(judge(&x, &no, &yes, &[]).unwrap_err(), ("proof", "N.".into()));
        assert_eq!(judge(&x, &yes, &no, &[]).unwrap_err(), ("help", "N.".into()));
        assert_eq!(judge(&x, &no, &no, &[]).unwrap_err().0, "both");
        assert_eq!(judge(&x, &yes, &None, &[]).unwrap_err().0, "help");
        // The same as something the user undid later than the proof.
        let e1: Verdict = Some((true, "Y.".into(), Some("e1".into())));
        assert_eq!(judge(&x, &yes, &e1, &[json!({ "state": "made", "noAt": iso(20.0) })]).unwrap_err().0, "board");
        assert!(judge(&x, &yes, &e1, &[json!({ "state": "made", "noAt": iso(5.0) })]).is_ok());
    }

    #[test]
    fn a_no_holds_until_there_is_new_proof() {
        let x = |newest| Proposal { title: "Show it".into(), after: Some("Show the page.".into()), newest, ..Default::default() };
        let o = |state: &str| json!({ "title": "Other", "key": note_key("Show the page."), "state": state, "noAt": iso(1_000.0) });
        assert!(said_no(&x(500.0), &[o("made")]).unwrap().contains("took this back"));
        assert!(said_no(&x(500.0), &[o("turned_down")]).unwrap().contains("turned down"));
        assert!(said_no(&x(2_000.0), &[o("made")]).is_none());
        assert!(said_no(&x(500.0), &[json!({ "title": "show it", "key": "z", "state": "ticket" })]).unwrap().contains("ticket"));
    }

    #[test]
    fn habits_are_counted_once() {
        let mut v = Value::Null;
        let m = |at: &str| json!({ "day": &at[..10], "ref": "b/t_1", "new": false, "at": at });
        let seen = [json!({ "id": "a", "name": "You ask twice", "seen": [m("2026-12-01T10:00:00.000Z"), m("2026-12-02T10:00:00.000Z")] })];
        let now = ckanban_core::time::parse_date("2026-12-03T00:00:00.000Z").unwrap();
        let n = count_habits(&mut v, "b", &seen, &[], now);
        assert_eq!(n, [json!({ "id": "a", "text": "You ask twice", "times": 2, "days": 2 })]);
        count_habits(&mut v, "b", &seen, &[], now);
        assert_eq!(v["boards"]["b"]["a"]["times"], 2, "the same messages after a stop");
        assert!(count_habits(&mut v, "b", &seen, &[("a".into(), Some("t_9".into()))], now).is_empty());
        assert_eq!((s(&v["boards"]["b"]["a"], "state"), s(&v["boards"]["b"]["a"], "card")), ("suggested", "t_9"));
    }

    /// "Can wait" 4: what the user took back outlasts any number of turned down ideas.
    #[test]
    fn the_users_no_is_kept() {
        let mut l: Vec<Value> = vec![json!({ "id": "u", "state": "made", "noAt": iso(1.0) }), json!({ "id": "d", "state": "deleted", "noAt": iso(1.0) }), json!({ "id": "m", "state": "made" })];
        l.extend((0..700).map(|i| json!({ "id": format!("n{i}"), "state": "turned_down", "noAt": iso(2.0) })));
        super::super::keep_offers(&mut l);
        assert_eq!(l.len(), 500);
        assert_eq!(l[..3].iter().map(|o| s(o, "id")).collect::<Vec<_>>(), ["u", "d", "m"]);
        assert_eq!(s(l.last().unwrap(), "id"), "n699");
    }

    /// "Can wait" 8: the first list, split by the board of each sighting.
    #[test]
    fn each_board_gets_its_own_habits() {
        let m = |b: &str, day: &str| json!({ "day": day, "ref": format!("{b}/t_1"), "new": false, "at": format!("{day}T10:00:00.000Z") });
        let old = json!({ "habits": {
            "two": { "name": "Both", "state": "suggested", "card": "t_9", "times": 90, "days": { "2026-12-01": 90 }, "seen": [m("a", "2026-12-01"), m("b", "2026-12-02"), m("b", "2026-12-02")], "words": "w" },
            "one": { "name": "Only a", "state": "watching", "times": 90, "days": { "2026-12-01": 90 }, "seen": [m("a", "2026-12-01")] },
        } });
        let v = habits_by_board(old);
        let x = |b: &str, id: &str| v["boards"][b][id].clone();
        assert_eq!((x("a", "two")["times"].clone(), x("b", "two")["times"].clone(), x("b", "two")["days"].clone()), (json!(1), json!(2), json!({ "2026-12-02": 2 })));
        assert_eq!((s(&x("b", "two"), "card"), s(&x("b", "two"), "words")), ("t_9", "w"));
        assert_eq!(x("a", "one")["times"], 90, "seen on one board: counted as before");
        assert!(x("b", "one").is_null() && v["habits"].is_null());
        assert_eq!(habits_by_board(v.clone()), v);
        assert!(!habit_list(&v, "b", LIST_MAX).contains("Only a"));
    }
}
