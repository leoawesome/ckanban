//! When a working ticket will probably be finished, and the one note when it runs late. No AI: the guess comes from how
//! long the last runs of the same kind of work took on this board. A whole feature's time is in `feature_time.rs`.
//!
//! - The history: `profiles/<slug>/run-times.json`, the last `KEEP` runs that ended well per kind of work, each with the
//!   time its builds, tests and commands took. Filled once from the saved tickets' first runs (`fill_run_times`, in the
//!   background after a start), then one entry per run that ends well. It can be deleted: the next start fills it again.
//! - The guess: worked out when a run starts and saved on the ticket as `finishTime`, so it neither moves nor gets lost in
//!   a restart. Every such run has `{kind, from}`; with at least `MIN_RUNS` past runs also `by` (3 in 4 were done), `late`
//!   (9 in 10 were), `guess` (the new time once it is late) and `usual` (builds and tests, ms).
//! - A work run counts by what the ticket is for, a first one and a later one alike. A reply that does the ticket's work
//!   is a kind of its own, `reply`: 4 in 5 are over within `REPLY_MS`, so only those that go on longer are kept, and the
//!   time shows from then on (`after`). Not a planning chat, a reply to another ticket or a main ticket's own run. The
//!   field goes with the run's end.
//! - The note: `late_runs_tick` looks at the running tickets only, and writes one line in the ticket's chat
//!   (`boardNotes`; a task's goes in its feature's chat). It alerts nobody and no AI reads it.

use std::collections::HashMap;
use std::path::PathBuf;

use ckanban_core::datafile::{self, formats};
use ckanban_core::jsnum::num;
use ckanban_core::time::iso;
use parking_lot::Mutex;
use serde_json::{Map, Value, json};

use super::board::{RunLoop, obj, ts};
use super::followup::iso_ms;
use super::rules;
use super::types::Chat;
use crate::index::ticket::Tk;

/// Past runs kept per kind of work.
pub const KEEP: usize = 40;
/// Fewer past runs than this: no guess.
pub const MIN_RUNS: usize = 10;
/// Runs with a build (or test) time needed before "usually 4" can be said.
const MIN_USUAL: usize = 5;
pub(super) const MIN: f64 = 60_000.0;
/// A run this long or longer says nothing about the usual (a Mac that slept through the night).
pub(super) const MAX_MS: f64 = 600.0 * MIN;
/// No run is called late before this.
const LATE_MIN_MS: f64 = 10.0 * MIN;
/// The new guess of a late run, as a share of its late point: about 7 in 10 late runs were done by then.
const GUESS_FACTOR: f64 = 1.8;
/// Shown times are rounded up to this.
const STEP_MS: f64 = 5.0 * MIN;
/// A run cut off by a restart carries on with the same times; off for longer than this (a Mac shut down for the night),
/// they move by the time it was off.
const OFF_MS: f64 = 10.0 * MIN;
/// The group of the replies, and how long one goes on before it shows a time.
const REPLY: &str = "reply";
const REPLY_MS: f64 = 5.0 * MIN;
/// The kinds of tool time kept with a run (`tool_time.rs`).
const TOOLS: [&str; 3] = ["build", "tests", "shell"];

/// One writer at a time (two runs of a board may end together; the fill reads, then writes).
static WRITE: Mutex<()> = Mutex::new(());

/// The group a ticket's run belongs to: what a task is for, else "card" (a card of its own).
pub fn kind_of(t: &Tk) -> String {
    t.kind.clone().unwrap_or_else(|| "card".into())
}

/// The length `share` of the sorted lengths stayed under.
fn under(sorted: &[f64], share: f64) -> f64 {
    sorted[(share * (sorted.len() - 1) as f64) as usize]
}

fn sorted(mut v: Vec<f64>) -> Vec<f64> {
    v.sort_by(f64::total_cmp);
    v
}

/// Up to the next 5 minutes on the clock.
fn round_up(at: f64) -> f64 {
    (at / STEP_MS).ceil() * STEP_MS
}

/// `by`, `late`, `guess` and `usual` for a run that started at `from` (ms), from the past runs of its group. None: too
/// few. The late point never comes before the time shown, which is rounded up.
pub fn guess(past: &[Value], from: f64) -> Option<Map<String, Value>> {
    let past = &past[past.len().saturating_sub(KEEP)..];
    let field = |k: &str| sorted(past.iter().filter_map(|r| r.get(k)?.as_f64()).filter(|v| *v > 0.0).collect());
    let ms = field("ms");
    if ms.len() < MIN_RUNS {
        return None;
    }
    let by = round_up(from + under(&ms, 0.75));
    let late = (from + under(&ms, 0.9).max(LATE_MIN_MS)).max(by);
    let again = round_up(from + GUESS_FACTOR * (late - from));
    let mut usual = Map::new();
    for k in ["build", "tests"] {
        let v = field(k);
        if v.len() >= MIN_USUAL {
            usual.insert(k.into(), num(under(&v, 0.5)));
        }
    }
    Some(obj(json!({ "by": iso(by), "late": iso(late), "guess": iso(again), "usual": usual })))
}

/// A run that ended well, as the history keeps it. None: its length says nothing.
fn past_run(t: &Tk, from: f64, end: f64) -> Option<Value> {
    let ms = end - from;
    if !(ms > 0.0 && ms < MAX_MS) {
        return None;
    }
    let mut r = obj(json!({ "id": t.id, "at": iso(end), "ms": num(ms.round()) }));
    if let Some(tools) = t.get("runTools").and_then(|x| x.get("ms")) {
        for k in TOOLS {
            if let Some(v) = tools.get(k).and_then(Value::as_f64) {
                r.insert(k.into(), num(v));
            }
        }
    }
    Some(Value::Object(r))
}

/// The finished first run a saved ticket still shows (a ticket keeps only its last run's times).
fn saved_run(t: &Tk) -> Option<Value> {
    if t.main || t.corrupt || !t.outcome_is("done") || t.get("runCount").and_then(Value::as_f64) != Some(1.0) {
        return None;
    }
    past_run(t, iso_ms(ts(t, "lastRunAt")?), iso_ms(ts(t, "runEndedAt")?))
}

/// The same run: of one ticket, ended within a minute (the fill reads the saved end, a run's end takes the clock).
fn same(a: &Value, b: &Value) -> bool {
    let end = |r: &Value| time(Some(r), "at").unwrap_or(0.0);
    a.get("id") == b.get("id") && (end(a) - end(b)).abs() < MIN
}

/// Adds `runs` to a group: each run once, oldest first, the last `KEEP`.
pub(super) fn add(kinds: &mut Map<String, Value>, kind: &str, runs: Vec<Value>) {
    let slot = kinds.entry(kind.to_string()).or_insert_with(|| json!([]));
    let mut list = slot.as_array().cloned().unwrap_or_default();
    for r in runs {
        if !list.iter().any(|x| same(x, &r)) {
            list.push(r);
        }
    }
    list.sort_by(|a, b| a.get("at").and_then(Value::as_str).cmp(&b.get("at").and_then(Value::as_str)));
    let drop = list.len().saturating_sub(KEEP);
    *slot = Value::Array(list.split_off(drop));
}

pub(super) fn time(f: Option<&Value>, k: &str) -> Option<f64> {
    f?.get(k)?.as_str().map(iso_ms).filter(|x| x.is_finite())
}

/// "8 min": whole minutes, at least 1.
fn minutes(ms: f64) -> String {
    format!("{} min", (ms / MIN).floor().max(1.0))
}

/// Builds or tests that took clearly longer than usual so far, the one furthest over: at least twice the usual and 3
/// minutes more. The call still open counts up to now.
fn slow_tools(t: &Tk, now: f64) -> Option<String> {
    let tools = t.get("runTools").filter(|r| r.get("run") == t.get("runStartedAt"))?;
    let usual = t.get("finishTime")?.get("usual")?;
    let open = tools.get("open").filter(|o| !o.is_null());
    let mut worst: Option<(f64, String)> = None;
    for (k, word) in [("build", "Builds"), ("tests", "Tests")] {
        let Some(was) = usual.get(k).and_then(Value::as_f64) else { continue };
        let mut took = tools.get("ms").and_then(|m| m.get(k)).and_then(Value::as_f64).unwrap_or(0.0);
        if open.and_then(|o| o.get("kind")).and_then(Value::as_str) == Some(k) {
            took += (now - time(open, "since").unwrap_or(now)).max(0.0);
        }
        let over = took - was;
        if took < 2.0 * was || over < 3.0 * MIN || worst.as_ref().is_some_and(|w| w.0 >= over) {
            continue;
        }
        let usually = if was < MIN { "under 1".to_string() } else { format!("{}", (was / MIN).round()) };
        worst = Some((over, format!("{word} have taken {} so far, usually {usually}.", minutes(took))));
    }
    worst.map(|w| w.1)
}

/// "It is still on step 3 of 4, “Check it on phone and desktop”, 14 min so far.": the step list this run keeps.
fn on_step(t: &Tk, now: f64) -> Option<String> {
    let plan = t.get("runPlan").filter(|p| p.get("runStartedAt") == t.get("runStartedAt"))?;
    let state = |i: &Value| i.get("state").and_then(Value::as_str).unwrap_or("").to_string();
    let kept: Vec<&Value> = plan.get("items")?.as_array()?.iter().filter(|i| state(i) != "dropped").collect();
    let n = kept.iter().position(|i| state(i) == "doing").or_else(|| kept.iter().position(|i| state(i) == "todo"))?;
    let text = kept[n].get("text").and_then(Value::as_str).unwrap_or("").trim().trim_end_matches('.');
    let so_far = time(Some(kept[n]), "startedAt").map(|s| now - s).filter(|ms| *ms >= MIN).map(|ms| format!(", {} so far", minutes(ms))).unwrap_or_default();
    Some(format!("It is still on step {} of {}, “{text}”{so_far}.", n + 1, kept.len()))
}

/// The late note's words, without the new guess (the chat adds it in the reader's own clock). `task`: the note goes in
/// the feature's chat, so it names the task.
pub fn late_text(t: &Tk, now: f64, task: bool) -> String {
    let head = if task { format!("“{}” is taking longer than usual.", t.title) } else { "Taking longer than usual.".to_string() };
    match slow_tools(t, now).or_else(|| on_step(t, now)) {
        Some(why) => format!("{head} {why}"),
        None => head,
    }
}

impl RunLoop {
    fn run_times_file(&self, slug: &str) -> PathBuf {
        ckanban_core::DataDir::new(self.root.clone()).profile_dir(slug).join("run-times.json")
    }

    /// The board's history. A missing or damaged file is an empty one: the next start fills it from the tickets.
    pub(super) fn run_times(&self, slug: &str) -> Map<String, Value> {
        let v = datafile::read_json(&self.run_times_file(slug)).ok().flatten();
        v.and_then(|v| v.as_object().cloned()).filter(|m| m.get("kinds").is_some_and(Value::is_object)).unwrap_or_else(|| obj(json!({ "version": 1, "filled": false, "kinds": {} })))
    }

    pub(super) fn change_run_times(&self, slug: &str, change: impl FnOnce(&mut Map<String, Value>)) {
        let _g = WRITE.lock();
        let mut all = self.run_times(slug);
        change(&mut all);
        if let Err(e) = datafile::write_json(&self.run_times_file(slug), &Value::Object(all), formats::RUN_TIMES) {
            eprintln!("[board] {slug}: run times not saved: {e}");
        }
    }

    /// Fills each board's history from its saved tickets, once per board. Blocking, off the request path: it goes over
    /// every ticket of a board in the kept lists (no file is read).
    pub fn fill_run_times(&self) {
        for slug in self.boards() {
            if self.shutting_down() {
                return;
            }
            self.fill_feature_times(&slug);
            if self.run_times(&slug).get("filled") == Some(&Value::Bool(true)) {
                continue;
            }
            let mut found: HashMap<String, Vec<Value>> = HashMap::new();
            for t in self.tickets.list(&slug).tickets.iter().filter(|t| !self.is_running(&slug, &t.id)) {
                if let Some(r) = saved_run(t) {
                    found.entry(kind_of(t)).or_default().push(r);
                }
            }
            self.add_runs(&slug, found, Some("filled"));
        }
    }

    /// `finishTime` for a turn that starts now; Null: this one gets none.
    pub(super) fn finish_time(&self, slug: &str, t: &Tk, chat: Option<&Chat>, now: f64) -> Value {
        if t.main || !rules::takes_slot(chat, false) {
            return Value::Null;
        }
        // Still there (a turn's end takes it away): a restart cut this run off, and it carries on.
        if let Some(f) = t.get("finishTime").and_then(Value::as_object)
            && let Some(from) = time(t.get("finishTime"), "from")
        {
            let seen = ["lastActivityAt", "runStartedAt"].iter().filter_map(|k| ts(t, k)).map(iso_ms).filter(|x| x.is_finite()).fold(from, f64::max);
            let off = now - seen;
            let mut f = f.clone();
            if off > OFF_MS {
                for k in ["from", "after", "by", "late", "guess"] {
                    if let Some(at) = time(t.get("finishTime"), k) {
                        // Shown times stay on the 5 minutes.
                        let at = at + off;
                        f.insert(k.into(), iso(if k == "by" || k == "guess" { round_up(at) } else { at }).into());
                    }
                }
            }
            return Value::Object(f);
        }
        let kind = if chat.is_some() { REPLY.to_string() } else { kind_of(t) };
        let past = self.run_times(slug).get("kinds").and_then(|k| k.get(&kind)).and_then(Value::as_array).cloned().unwrap_or_default();
        let mut f = obj(json!({ "kind": kind, "from": iso(now) }));
        if let Some(times) = guess(&past, now) {
            f.extend(times);
            if kind == REPLY {
                f.insert("after".into(), iso(now + REPLY_MS).into());
            }
        }
        Value::Object(f)
    }

    /// A turn is over: its times go, and one that ended well goes into the history (blocking). Cut off by a shutdown it
    /// keeps them: it carries on after the next start.
    pub(super) fn turn_ended(&self, slug: &str, id: &str) {
        if self.shutting_down() {
            return;
        }
        let Some(t) = self.get(slug, id).filter(|t| t.is("finishTime")) else { return };
        self.keep_turn(slug, &t);
        self.patch_quiet(slug, id, obj(json!({ "finishTime": null })));
    }

    fn keep_turn(&self, slug: &str, t: &Tk) {
        let Some(kind) = t.get("finishTime").and_then(|f| f.get("kind")).and_then(Value::as_str).filter(|_| t.outcome_is("done")) else { return };
        let Some(mut r) = time(t.get("finishTime"), "from").and_then(|from| past_run(t, from, self.now())) else { return };
        if kind == REPLY && r["ms"].as_f64().is_none_or(|ms| ms < REPLY_MS) {
            return;
        }
        // What it was told, so how good the guesses are can be counted later.
        for k in ["by", "noted"] {
            if let Some(v) = t.get("finishTime").and_then(|f| f.get(k)) {
                r[k] = v.clone();
            }
        }
        self.add_runs(slug, HashMap::from([(kind.to_string(), vec![r])]), None);
    }

    /// Runs past their late point get their note. Cheap: it looks only at the tickets running now.
    pub fn late_runs_tick(&self) {
        let now = self.now();
        for (slug, id) in self.running_tickets() {
            let Some(t) = self.get(&slug, &id) else { continue };
            let f = t.get("finishTime");
            let due = t.status == "in_progress" && time(f, "late").is_some_and(|l| now > l) && !f.is_some_and(|f| crate::runs::js::truthy(f.get("noted")));
            // "Nothing for you to do" isn't true while it waits for the user: the note comes once that is over.
            if due && !self.needs_user_now(&slug, &t) {
                self.late_note(&slug, &t, now);
            }
        }
    }

    /// The run is quiet for long (`stalled`) or waits for a sign-in.
    fn needs_user_now(&self, slug: &str, t: &Tk) -> bool {
        t.is("stalled") || self.browsers.as_ref().is_some_and(|b| b.board_browsers.sign_in_pause_view(slug, &t.id).is_some())
    }

    /// Writes the note, once per run: it carries the run's start (`late`), so a note already there is never doubled, also
    /// when the board stopped between the two writes.
    fn late_note(&self, slug: &str, t: &Tk, now: f64) {
        let Some(from) = t.get("finishTime").and_then(|f| f.get("from")).cloned() else { return };
        let list = self.tickets.list(slug);
        let main = if t.tool { crate::index::family::main_of(&list, t).map(|i| list.tickets[i].id.clone()).filter(|m| *m != t.id) } else { None };
        let text = late_text(t, now, main.is_some());
        let guess = time(t.get("finishTime"), "guess").filter(|g| *g > now).map(iso);
        let note = json!({ "at": iso(now), "ticketId": t.id, "text": text, "late": from, "guess": guess });
        let host = main.unwrap_or_else(|| t.id.clone());
        let saved = self.tickets.update_with(slug, &host, |meta| {
            let mut notes = meta.get("boardNotes").and_then(Value::as_array).cloned().unwrap_or_default();
            if notes.iter().any(|n| n.get("ticketId") == note.get("ticketId") && n.get("late") == note.get("late")) {
                return Ok(Map::new());
            }
            notes.push(note);
            let keep = notes.len().saturating_sub(30);
            Ok(obj(json!({ "boardNotes": notes[keep..].to_vec() })))
        });
        if let Err((_, e)) = saved {
            eprintln!("[board] {slug}/{}: late note not saved: {e}", t.id);
            return;
        }
        let _ = self.tickets.update_with(slug, &t.id, |meta| {
            let Some(mut f) = meta.get("finishTime").and_then(Value::as_object).filter(|f| f.get("from") == Some(&from)).cloned() else { return Ok(Map::new()) };
            f.insert("noted".into(), iso(now).into());
            Ok(obj(json!({ "finishTime": f })))
        });
    }
}

#[cfg(test)]
pub(super) mod tests {
    use super::super::board::{ActiveRun, RunSt};
    use super::super::test_board::{Board, board, open_at, ticket};
    use super::*;

    pub const T0: f64 = 1_800_000_000_000.0; // on a full 5 minutes

    /// Past runs of these lengths, in minutes.
    pub fn past(mins: &[f64]) -> Vec<Value> {
        mins.iter().enumerate().map(|(i, m)| json!({ "id": format!("t{i}"), "at": iso(T0 - 1e9 + i as f64), "ms": m * MIN })).collect()
    }
    fn at(f: &Map<String, Value>, k: &str) -> f64 {
        (iso_ms(f[k].as_str().unwrap()) - T0) / MIN
    }
    /// A board whose clock the test moves, with a history of ten builds of 11 to 20 minutes.
    pub fn timed() -> (Board, std::sync::Arc<Mutex<f64>>) {
        let mut b = board();
        let clock = std::sync::Arc::new(Mutex::new(T0));
        (b.core, b.runs) = again(&b, &clock);
        let runs: Vec<Value> = past(&(11..=20).map(f64::from).collect::<Vec<_>>());
        b.runs.change_run_times("b", |all| {
            all.insert("filled".into(), true.into());
            add(all.get_mut("kinds").unwrap().as_object_mut().unwrap(), "build", runs);
        });
        (b, clock)
    }
    /// The board as a restart opens it, from the same files.
    pub fn again(b: &Board, clock: &std::sync::Arc<Mutex<f64>>) -> (std::sync::Arc<crate::core::Core>, std::sync::Arc<RunLoop>) {
        let profile = serde_json::from_slice(&std::fs::read(b.runs.root.join("profiles/b/profile.json")).unwrap()).unwrap();
        let c = clock.clone();
        open_at(&b.runs.root, profile, std::sync::Arc::new(move || *c.lock()))
    }
    /// The ticket counts as running.
    pub fn hold(runs: &RunLoop, id: &str) {
        let (done, _) = tokio::sync::watch::channel(false);
        let run = ActiveRun { slug: "b".into(), id: id.into(), no_edit: false, st: Mutex::new(RunSt { started: true, ..Default::default() }), done };
        runs.state.lock().runs.insert(RunLoop::key("b", id), std::sync::Arc::new(run));
    }
    pub fn get(b: &Board, id: &str) -> std::sync::Arc<Tk> {
        b.runs.get("b", id).unwrap()
    }
    fn notes(b: &Board, id: &str) -> Vec<Value> {
        get(b, id).get("boardNotes").and_then(Value::as_array).cloned().unwrap_or_default()
    }

    #[test]
    fn the_guess_is_three_in_four_then_nine_in_ten_then_1_8_times_that() {
        // 1 to 40 minutes: 3 in 4 stayed under 30, 9 in 10 under 36.
        let f = guess(&past(&(1..=40).map(f64::from).collect::<Vec<_>>()), T0).unwrap();
        assert_eq!((at(&f, "by"), at(&f, "late"), at(&f, "guess")), (30.0, 36.0, 65.0));
        // Only the last 40 count: 40 short ones after 40 long ones.
        let mut long = past(&[500.0; 40]);
        long.extend(past(&[12.0; 40]));
        assert_eq!(at(&guess(&long, T0).unwrap(), "by"), 15.0);
    }

    #[test]
    fn shown_times_round_up_and_late_never_comes_before_them() {
        // A run that starts at 2 past: 3 in 4 took 6 min, so 8 past is shown as 10 past.
        let f = guess(&past(&[6.0; 10]), T0 + 2.0 * MIN).unwrap();
        assert_eq!(at(&f, "by"), 10.0);
        // 9 in 10 took 6 min too: nothing is late before 10 minutes.
        assert_eq!(at(&f, "late"), 12.0);
        // 11 min from 2 past is 13 past, shown as 15 past: not late before that.
        let f = guess(&past(&[11.0; 10]), T0 + 2.0 * MIN).unwrap();
        assert_eq!((at(&f, "by"), at(&f, "late")), (15.0, 15.0));
    }

    #[test]
    fn too_few_past_runs_give_no_guess() {
        assert!(guess(&past(&[5.0; 9]), T0).is_none());
        assert!(guess(&past(&[5.0; 10]), T0).is_some());
    }

    #[test]
    fn the_usual_tool_time_needs_five_runs_that_had_it() {
        let mut p = past(&[20.0; 10]);
        for r in p.iter_mut().take(5) {
            r["tests"] = json!(4.0 * MIN);
        }
        p[0]["build"] = json!(MIN);
        assert_eq!(guess(&p, T0).unwrap()["usual"], json!({ "tests": 240000 }));
    }

    fn tk(v: Value) -> Tk {
        Tk::from_json(v.as_object().unwrap().clone(), false)
    }

    #[test]
    fn the_note_names_slow_tests_then_the_step_then_nothing() {
        let run = iso(T0);
        let plan = json!({ "runStartedAt": run, "at": run, "items": [
            { "text": "Read", "state": "done" }, { "text": "Old", "state": "dropped" },
            { "text": "Check it on phone and desktop", "state": "doing", "startedAt": iso(T0 + 6.0 * MIN) }, { "text": "Land", "state": "todo" }] });
        let t = |ms: Value, open: Value, plan: &Value| tk(json!({ "id": "t1", "title": "Fix the jump", "runStartedAt": run, "runPlan": plan,
            "finishTime": { "from": run, "usual": { "tests": 4.0 * MIN, "build": 10.0 * MIN } }, "runTools": { "run": run, "ms": ms, "open": open } }));
        let now = T0 + 20.0 * MIN;
        // 3 minutes of tests done, and one going for 5: twice the usual.
        let slow = t(json!({ "tests": 3.0 * MIN }), json!({ "kind": "tests", "since": iso(now - 5.0 * MIN) }), &plan);
        assert_eq!(late_text(&slow, now, false), "Taking longer than usual. Tests have taken 8 min so far, usually 4.");
        // A little over the usual isn't the reason.
        let step = t(json!({ "tests": 6.0 * MIN, "build": 12.0 * MIN }), Value::Null, &plan);
        assert_eq!(late_text(&step, now, false), "Taking longer than usual. It is still on step 2 of 3, “Check it on phone and desktop”, 14 min so far.");
        assert_eq!(late_text(&step, now, true), "“Fix the jump” is taking longer than usual. It is still on step 2 of 3, “Check it on phone and desktop”, 14 min so far.");
        // An earlier run's list says nothing about this one.
        let old = t(json!({}), Value::Null, &json!({ "runStartedAt": iso(T0 - MIN), "items": plan["items"] }));
        assert_eq!(late_text(&old, now, false), "Taking longer than usual.");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_run_that_does_the_tickets_work_gets_times_once_there_are_enough_past_ones() {
        let (b, _) = timed();
        let of = |fields: Value, chat: Option<&Chat>| {
            let id = ticket(&b, "T", fields);
            b.runs.finish_time("b", &get(&b, &id), chat, T0)
        };
        let f = of(json!({ "kind": "build" }), None);
        assert_eq!((f["kind"].as_str(), f["by"].as_str()), (Some("build"), Some(iso(T0 + 20.0 * MIN).as_str())));
        // Too few of its kind: the start is kept for the history, without times.
        assert_eq!(of(json!({ "kind": "fix" }), None), json!({ "kind": "fix", "from": iso(T0) }));
        assert_eq!(of(json!({}), None), json!({ "kind": "card", "from": iso(T0) }));
        // A later run is guessed like a first one.
        assert_eq!(of(json!({ "kind": "build", "runCount": 3 }), None), f);
        // A planning chat, a reply to another ticket and a main ticket's own run get none.
        let act = Chat { mode: "act".into(), ..Default::default() };
        assert_eq!(of(json!({ "kind": "build" }), Some(&Chat { mode: "refine".into(), ..act.clone() })), Value::Null);
        assert_eq!(of(json!({ "kind": "build" }), Some(&Chat { quiet: true, ..act.clone() })), Value::Null);
        assert_eq!(of(json!({ "kind": "build", "main": true }), None), Value::Null);
        assert_eq!(of(json!({ "kind": "build", "main": true }), Some(&act)), Value::Null);
        // A reply that does the work is a kind of its own, and shows its time only once it has gone on for 5 minutes.
        assert_eq!(of(json!({ "kind": "build" }), Some(&act)), json!({ "kind": "reply", "from": iso(T0) }));
        b.runs.add_runs("b", HashMap::from([("reply".to_string(), past(&[14.0; 10]))]), None);
        let r = of(json!({ "kind": "build" }), Some(&act));
        assert_eq!((r["after"].as_str(), r["by"].as_str()), (Some(iso(T0 + 5.0 * MIN).as_str()), Some(iso(T0 + 15.0 * MIN).as_str())));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_turns_end_takes_its_times_away_so_the_next_one_starts_its_own() {
        let (b, clock) = timed();
        for outcome in ["done", "needs_input"] {
            *clock.lock() = T0;
            let id = ticket(&b, "T", json!({ "kind": "build" }));
            let f = b.runs.finish_time("b", &get(&b, &id), None, T0);
            b.core.tickets.patch("b", &id, obj(json!({ "finishTime": f, "outcome": outcome, "runStartedAt": iso(T0) }))).unwrap();
            *clock.lock() = T0 + 30.0 * MIN;
            b.runs.turn_ended("b", &id);
            assert!(!get(&b, &id).is("finishTime"), "{outcome}");
            // A run that starts right away, before the last one is cleared off the card.
            assert_eq!(b.runs.finish_time("b", &get(&b, &id), None, T0 + 30.0 * MIN)["from"], iso(T0 + 30.0 * MIN));
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_restart_keeps_the_times_and_a_night_off_moves_them() {
        let (b, _) = timed();
        let f = json!({ "kind": "build", "from": iso(T0), "by": iso(T0 + 20.0 * MIN), "late": iso(T0 + 21.0 * MIN), "guess": iso(T0 + 40.0 * MIN), "noted": "x" });
        let id = ticket(&b, "T", json!({ "kind": "build", "finishTime": f, "runStartedAt": iso(T0), "lastActivityAt": iso(T0 + 5.0 * MIN) }));
        assert_eq!(b.runs.finish_time("b", &get(&b, &id), None, T0 + 14.0 * MIN), f);
        let moved = b.runs.finish_time("b", &get(&b, &id), None, T0 + 605.0 * MIN);
        let m = moved.as_object().unwrap();
        assert_eq!((at(m, "from"), at(m, "by"), at(m, "late")), (600.0, 620.0, 621.0));
        assert_eq!(moved["noted"], "x");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_history_fills_from_saved_tickets_once_and_grows_by_runs_that_end_well() {
        let b = board();
        let run = |mins: f64, more: Value| {
            let mut f = json!({ "kind": "fix", "status": "review", "outcome": "done", "runCount": 1, "lastRunAt": iso(T0), "runEndedAt": iso(T0 + mins * MIN), "runTools": { "run": null, "ms": { "tests": 1000, "browser": 5 }, "open": null } });
            f.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
            ticket(&b, "T", f)
        };
        let a = run(7.0, json!({}));
        // Not a first run, not a good end, a length that says nothing.
        run(8.0, json!({ "runCount": 2 }));
        run(8.0, json!({ "outcome": "failed" }));
        run(700.0, json!({}));
        b.runs.fill_run_times();
        let kinds = || b.runs.run_times("b")["kinds"].clone();
        assert_eq!(kinds(), json!({ "fix": [{ "id": a, "at": iso(T0 + 7.0 * MIN), "ms": 420000, "tests": 1000 }] }));
        // The fill runs once.
        run(9.0, json!({}));
        b.runs.fill_run_times();
        assert_eq!(kinds()["fix"].as_array().unwrap().len(), 1);
        // A run that ends well is added, once; one that ends with a question isn't.
        let start = iso(b.runs.now() - 5.0 * MIN);
        let c = run(5.0, json!({ "finishTime": { "kind": "fix", "from": start } }));
        b.runs.turn_ended("b", &c);
        b.runs.turn_ended("b", &c);
        let d = run(5.0, json!({ "outcome": "needs_input", "finishTime": { "kind": "fix", "from": start } }));
        b.runs.turn_ended("b", &d);
        let ids: Vec<Value> = kinds()["fix"].as_array().unwrap().iter().map(|r| r["id"].clone()).collect();
        assert_eq!(ids.len(), 2);
        assert!(ids.contains(&json!(c)));
        // A later run of the same ticket counts too. Of the replies only the long ones do.
        let ended = |kind: &str, mins: f64| b.core.tickets.patch("b", &c, obj(json!({ "runCount": 2, "finishTime": { "kind": kind, "from": iso(b.runs.now() - mins * MIN) } }))).map(|_| b.runs.turn_ended("b", &c)).unwrap();
        b.runs.change_run_times("b", |all| {
            let old = all["kinds"]["fix"].as_array_mut().unwrap().iter_mut().find(|r| r["id"] == json!(c)).unwrap();
            old["at"] = iso(iso_ms(old["at"].as_str().unwrap()) - 60.0 * MIN).into();
        });
        ended("fix", 9.0);
        assert_eq!(kinds()["fix"].as_array().unwrap().len(), 3);
        ended("reply", 4.0);
        assert_eq!(kinds().get("reply"), None);
        ended("reply", 6.0);
        assert_eq!(kinds()["reply"][0]["ms"].as_f64().map(|ms| (ms / MIN).round()), Some(6.0));
    }

    #[test]
    fn a_group_keeps_its_last_40() {
        let mut kinds = Map::new();
        add(&mut kinds, "fix", past(&[1.0; 45]));
        let l = kinds["fix"].as_array().unwrap();
        assert_eq!((l.len(), l[0]["id"].as_str()), (KEEP, Some("t5")));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_late_run_gets_one_note_also_after_a_restart() {
        let (b, clock) = timed();
        let id = ticket(&b, "Fix the jump", json!({ "kind": "build", "status": "in_progress" }));
        let f = b.runs.finish_time("b", &get(&b, &id), None, T0);
        b.core.tickets.patch("b", &id, obj(json!({ "finishTime": f }))).unwrap();
        let before = get(&b, &id);
        hold(&b.runs, &id);
        *clock.lock() = T0 + 20.0 * MIN;
        b.runs.late_runs_tick();
        assert!(notes(&b, &id).is_empty(), "past the shown time, not late yet");
        *clock.lock() = T0 + 21.0 * MIN;
        // It waits for the user: not now.
        b.core.tickets.patch("b", &id, obj(json!({ "stalled": { "minutes": 5 } }))).unwrap();
        b.runs.late_runs_tick();
        assert!(notes(&b, &id).is_empty());
        b.core.tickets.patch("b", &id, obj(json!({ "stalled": null }))).unwrap();
        b.runs.late_runs_tick();
        b.runs.late_runs_tick();
        assert_eq!(notes(&b, &id), vec![json!({ "at": iso(T0 + 21.0 * MIN), "ticketId": id, "text": "Taking longer than usual.", "late": iso(T0), "guess": f["guess"] })]);
        // The ticket stays where it was, and nothing waits for the AI or the user.
        let t = get(&b, &id);
        assert_eq!((t.status.as_str(), t.get("outcome"), t.get("queued")), ("in_progress", before.get("outcome"), before.get("queued")));
        // The board stopped before it could mark the run: the note itself says it is there.
        b.core.tickets.patch("b", &id, obj(json!({ "finishTime": f }))).unwrap();
        let (_core, runs) = again(&b, &clock);
        hold(&runs, &id);
        runs.late_runs_tick();
        assert_eq!(runs.get("b", &id).unwrap().get("boardNotes").unwrap().as_array().unwrap().len(), 1);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_tasks_note_goes_in_its_features_chat() {
        let (b, clock) = timed();
        let main = ticket(&b, "Feature", json!({ "main": true, "status": "review" }));
        let id = ticket(&b, "Build the card", json!({ "kind": "build", "tool": true, "parentId": main, "status": "in_progress" }));
        let f = b.runs.finish_time("b", &get(&b, &id), None, T0);
        b.core.tickets.patch("b", &id, obj(json!({ "finishTime": f }))).unwrap();
        hold(&b.runs, &id);
        // Past the new guess too (the board was busy): no time is named.
        *clock.lock() = T0 + 90.0 * MIN;
        b.runs.late_runs_tick();
        b.runs.late_runs_tick();
        assert!(notes(&b, &id).is_empty());
        let n = notes(&b, &main);
        assert_eq!(n.len(), 1);
        assert_eq!((n[0]["text"].as_str(), &n[0]["ticketId"], &n[0]["guess"]), (Some("“Build the card” is taking longer than usual."), &json!(id), &Value::Null));
        assert_eq!(get(&b, &main).status, "review");
    }
}
