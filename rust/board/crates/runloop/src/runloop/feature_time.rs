//! When all of a feature's tasks will probably be done. The same guess as a run's (`finish_time.rs`), one level up: from
//! how long this board's features kept working at a stretch.
//!
//! - A stretch: from the start of a feature's first task run to the end of its last one, with less than `GAP_MS` of
//!   nothing in between. The main ticket's own runs bridge a gap; they aren't tasks.
//! - The guess: once a stretch has 2 tasks (running, lined up or done in it), `featureTime` on the main ticket, from past
//!   stretches with as many tasks (2, 3, or 4 and more; too few of those: of any size). Worked out again only when tasks
//!   are added and the feature grows into the next size: then the start stays and the times move.
//! - The history: `feature2`, `feature3` and `feature4` in `run-times.json`, filled once from the saved tickets, then one
//!   entry per stretch that ended by itself.
//! - No note in the chat: a late task already writes its own there.
//! - All of it is worked out by `feature_times_tick`, which looks only at the features working now or a moment ago.

use std::collections::{HashMap, HashSet};

use ckanban_core::jsnum::num;
use ckanban_core::time::iso;
use serde_json::{Map, Value, json};

use super::board::{RunLoop, obj, ts};
use super::finish_time::{KEEP, MAX_MS, MIN, MIN_RUNS, add, guess, time};
use super::followup::iso_ms;
use crate::families::plan::waits_to_start;
use crate::index::family::{feature_rows, main_of};
use crate::index::store::BoardList;
use crate::index::ticket::Tk;

/// A feature that did nothing for this long has ended its stretch (a pause for the user, a rest at a limit, the night).
const GAP_MS: f64 = 15.0 * MIN;
/// The stretches kept apart by their number of tasks: 2, 3, 4 and more.
const SIZES: [usize; 3] = [2, 3, 4];

/// Features seen working, with when that was last: (board, main ticket) to ms. None: not looked at since the start.
pub type Seen = Option<HashMap<(String, String), f64>>;

struct Span {
    a: f64,
    z: f64,
    /// The task it was; None: the main ticket's own run.
    task: Option<String>,
}

#[derive(Debug, PartialEq)]
struct Stretch {
    from: f64,
    end: f64,
    tasks: usize,
}

fn size_of(tasks: usize) -> usize {
    tasks.clamp(SIZES[0], SIZES[2])
}

fn group(size: usize) -> String {
    format!("feature{size}")
}

fn at(t: &Tk, k: &str) -> Option<f64> {
    ts(t, k).map(iso_ms).filter(|x| x.is_finite())
}

/// A feature's tasks: not a sub-feature (it has its own times), a group, or a card gathered into it.
fn tasks_of<'a>(list: &'a BoardList, main: &str) -> Vec<&'a Tk> {
    let rows = feature_rows(list, main);
    rows.iter().map(|r| list.at(r.idx)).filter(|t| t.tool && !t.main && !matches!(t.kind.as_deref(), Some("group" | "round"))).collect()
}

/// The runs a saved ticket still shows: its last one, and the one going now.
fn spans(t: &Tk, task: bool, running: bool, now: f64, out: &mut Vec<Span>) {
    let task = task.then(|| t.id.clone());
    if let (Some(a), Some(z)) = (at(t, "lastRunAt"), at(t, "runEndedAt"))
        && z > a
        && z - a < MAX_MS
    {
        out.push(Span { a, z, task: task.clone() });
    }
    if running && let Some(a) = at(t, "runStartedAt") {
        out.push(Span { a, z: now.max(a), task });
    }
}

fn stretches(mut spans: Vec<Span>) -> Vec<Stretch> {
    spans.sort_by(|x, y| x.a.total_cmp(&y.a));
    let mut out = Vec::new();
    let mut cur: Vec<Span> = Vec::new();
    let mut end = f64::MIN;
    let mut close = |cur: &mut Vec<Span>| {
        let tasks: Vec<&Span> = cur.iter().filter(|s| s.task.is_some()).collect();
        if !tasks.is_empty() {
            out.push(Stretch {
                from: tasks.iter().map(|s| s.a).fold(f64::MAX, f64::min),
                end: tasks.iter().map(|s| s.z).fold(f64::MIN, f64::max),
                tasks: tasks.iter().filter_map(|s| s.task.as_deref()).collect::<HashSet<_>>().len(),
            });
        }
        cur.clear();
    };
    for s in spans {
        if s.a - end >= GAP_MS {
            close(&mut cur);
        }
        end = end.max(s.z);
        cur.push(s);
    }
    close(&mut cur);
    out
}

/// Running or lined up to run. planned: the feature's plan runs, so it starts the tasks in Backlog that wait for another
/// one by itself (not the user's own steps, nor those that wait for a start).
fn at_work(t: &Tk, running: bool, planned: bool) -> bool {
    running || matches!(t.status.as_str(), "ready" | "in_progress") || (planned && t.status == "backlog" && !t.with_you() && !waits_to_start(t))
}

impl RunLoop {
    /// `by`, `late` and `guess` for a stretch of `size` tasks that started at `from`. None: too few past ones.
    fn feature_guess(&self, slug: &str, size: usize, from: f64) -> Option<Map<String, Value>> {
        let all = self.run_times(slug);
        let of = |s: usize| all.get("kinds").and_then(|k| k.get(group(s))).and_then(Value::as_array).cloned().unwrap_or_default();
        let mut past = of(size);
        if past.len() < MIN_RUNS {
            past = SIZES.into_iter().flat_map(of).collect();
            past.sort_by(|a, b| a.get("at").and_then(Value::as_str).cmp(&b.get("at").and_then(Value::as_str)));
            let drop = past.len().saturating_sub(KEEP);
            past.drain(..drop);
        }
        let mut f = guess(&past, from)?;
        f.remove("usual");
        Some(f)
    }

    fn set_feature_time(&self, slug: &str, main: &str, from: f64, tasks: usize) {
        let mut f = obj(json!({ "from": iso(from), "tasks": size_of(tasks) }));
        f.extend(self.feature_guess(slug, size_of(tasks), from).unwrap_or_default());
        self.patch_quiet(slug, main, obj(json!({ "featureTime": f })));
    }

    /// The times of the features at work: started, moved when they grow, ended. Cheap: it looks at the running tickets'
    /// features and at those seen working in the last minutes.
    pub fn feature_times_tick(&self) {
        let now = self.now();
        let mut seen = self.features_seen.lock();
        let seen = seen.get_or_insert_with(|| self.features_left(now));
        let mut working: HashSet<(String, String)> = HashSet::new();
        for (slug, id) in self.running_tickets() {
            let list = self.tickets.list(&slug);
            if let Some(m) = list.get(&id).and_then(|t| main_of(&list, t)) {
                working.insert((slug, list.at(m).id.clone()));
            }
        }
        let known: HashSet<(String, String)> = seen.keys().cloned().collect();
        for key in known.union(&working) {
            let (slug, id) = key;
            let list = self.tickets.list(slug);
            let Some(main) = list.get(id) else {
                seen.remove(key);
                continue;
            };
            let on = working.contains(key);
            let rested = seen.get(key).is_some_and(|last| now - last >= GAP_MS);
            let mut has = time(main.get("featureTime"), "from");
            if rested || (!on && main.status == "done") {
                if let Some(from) = has.take() {
                    self.stretch_over(slug, &list, main, from);
                }
                seen.remove(key);
            }
            if !on {
                continue;
            }
            seen.insert(key.clone(), now);
            let tasks = tasks_of(&list, id);
            let runs = |t: &Tk| self.is_running(slug, &t.id);
            let planned = main.plan_state() == Some("running");
            let count = |from: f64| tasks.iter().filter(|t| at_work(t, runs(t), planned) || at(t, "runEndedAt").is_some_and(|z| z >= from)).count();
            match has {
                Some(from) => {
                    let was = main.get("featureTime").and_then(|f| f.get("tasks")).and_then(Value::as_f64).unwrap_or(0.0);
                    if size_of(count(from)) as f64 > was {
                        self.set_feature_time(slug, id, from, count(from));
                    }
                }
                // A main ticket's own run starts nothing: only a task does.
                None if tasks.iter().any(|t| runs(t)) => {
                    let mut all = Vec::new();
                    spans(main, false, self.is_running(slug, id), now, &mut all);
                    tasks.iter().for_each(|t| spans(t, true, runs(t), now, &mut all));
                    // After a rest it starts anew: a run that went on through it (the Mac slept) says nothing about when.
                    let from = if rested { Some(now) } else { stretches(all).last().map(|s| s.from) };
                    if let Some(from) = from
                        && count(from) >= SIZES[0]
                    {
                        self.set_feature_time(slug, id, from, count(from));
                    }
                }
                None => {}
            }
        }
    }

    /// After a start: the features whose stretch the last daemon left open, with when anything of theirs last happened.
    /// Goes over the kept lists once; no file is read.
    fn features_left(&self, now: f64) -> HashMap<(String, String), f64> {
        let mut out = HashMap::new();
        for slug in self.boards() {
            let list = self.tickets.list(&slug);
            for m in list.tickets.iter().filter(|t| t.main && t.is("featureTime")) {
                let last = tasks_of(&list, &m.id).into_iter().chain([&**m]).flat_map(|t| ["lastActivityAt", "runStartedAt", "runEndedAt"].map(|k| at(t, k))).flatten().fold(f64::MIN, f64::max);
                out.insert((slug.clone(), m.id.clone()), last.min(now));
            }
        }
        out
    }

    /// Nothing of the feature has worked for a while: its stretch goes into the history and its times go.
    fn stretch_over(&self, slug: &str, list: &BoardList, main: &Tk, from: f64) {
        let tasks = tasks_of(list, &main.id);
        // A run without an end was cut off (the Mac slept or was shut down): how long it would have taken isn't known.
        let cut = tasks.iter().any(|t| t.is("runStartedAt"));
        let ended: Vec<f64> = tasks.iter().filter_map(|t| at(t, "runEndedAt")).filter(|z| *z > from).collect();
        let end = ended.iter().copied().fold(from, f64::max);
        if !cut && ended.len() >= SIZES[0] && end - from < MAX_MS {
            let mut r = stretch_entry(&main.id, from, end);
            // What it was told, so how good the guesses are can be counted later.
            for k in ["by", "late"] {
                if let Some(v) = main.get("featureTime").and_then(|f| f.get(k)) {
                    r[k] = v.clone();
                }
            }
            self.add_runs(slug, HashMap::from([(group(size_of(ended.len())), vec![r])]), None);
        }
        self.patch_quiet(slug, &main.id, obj(json!({ "featureTime": null })));
    }

    /// The history of a board that has none for its features yet, from its saved tickets (each shows only its last run,
    /// which is close enough). Blocking, off the request path; no file is read.
    pub(super) fn fill_feature_times(&self, slug: &str) {
        if self.run_times(slug).get("features") == Some(&Value::Bool(true)) {
            return;
        }
        let now = self.now();
        let list = self.tickets.list(slug);
        let mut found: HashMap<String, Vec<Value>> = HashMap::new();
        for m in list.tickets.iter().filter(|t| t.main) {
            let mut all = Vec::new();
            spans(m, false, false, now, &mut all);
            tasks_of(&list, &m.id).iter().for_each(|t| spans(t, true, false, now, &mut all));
            // One that ended a moment ago may still go on: `feature_times_tick` adds it.
            for s in stretches(all).into_iter().filter(|s| s.tasks >= SIZES[0] && s.end - s.from < MAX_MS && now - s.end >= GAP_MS) {
                found.entry(group(size_of(s.tasks))).or_default().push(stretch_entry(&m.id, s.from, s.end));
            }
        }
        self.add_runs(slug, found, Some("features"));
    }

    /// Adds entries to the history, each group's oldest dropped; `done`: the fill that is now over.
    pub(super) fn add_runs(&self, slug: &str, runs: HashMap<String, Vec<Value>>, done: Option<&str>) {
        self.change_run_times(slug, |all| {
            if let Some(kinds) = all.get_mut("kinds").and_then(Value::as_object_mut) {
                for (kind, runs) in runs {
                    add(kinds, &kind, runs);
                }
            }
            if let Some(k) = done {
                all.insert(k.into(), Value::Bool(true));
            }
        });
    }
}

fn stretch_entry(main: &str, from: f64, end: f64) -> Value {
    json!({ "id": main, "at": iso(end), "ms": num((end - from).round()) })
}

#[cfg(test)]
mod tests {
    use super::super::finish_time::tests::{T0, again, get, hold, past, timed};
    use super::super::test_board::{Board, ticket};
    use super::*;

    type Clock = std::sync::Arc<parking_lot::Mutex<f64>>;

    /// A board where two tasks usually take 40 minutes, three 60 and more 100.
    fn features() -> (Board, Clock) {
        let (b, clock) = timed();
        b.runs.add_runs("b", [(2, 40.0), (3, 60.0), (4, 100.0)].map(|(s, m)| (group(s), past(&[m; 10]))).into(), Some("features"));
        (b, clock)
    }
    fn task(b: &Board, main: &str, status: &str) -> String {
        ticket(b, "Task", json!({ "kind": "build", "tool": true, "parentId": main, "status": status }))
    }
    fn start(b: &Board, id: &str, at: f64) {
        b.core.tickets.patch("b", id, obj(json!({ "status": "in_progress", "runStartedAt": iso(at) }))).unwrap();
        hold(&b.runs, id);
    }
    fn end(b: &Board, id: &str, from: f64, at: f64) {
        b.runs.state.lock().runs.remove(&RunLoop::key("b", id));
        b.core.tickets.patch("b", id, obj(json!({ "status": "done", "outcome": "done", "runStartedAt": null, "lastRunAt": iso(from), "runEndedAt": iso(at) }))).unwrap();
    }
    /// from, tasks and by of the feature's time, in minutes from T0.
    fn seen(b: &Board, main: &str) -> Option<(f64, f64, f64)> {
        let t = get(b, main);
        let f = t.get("featureTime").filter(|f| !f.is_null())?;
        let m = |k: &str| (time(Some(f), k).unwrap() - T0) / MIN;
        Some((m("from"), f["tasks"].as_f64().unwrap(), m("by")))
    }
    fn kept(b: &Board, size: usize) -> Vec<Value> {
        b.runs.run_times("b")["kinds"].get(group(size)).and_then(Value::as_array).cloned().unwrap_or_default().into_iter().filter(|r| r["id"].as_str().is_some_and(|id| id.starts_with("t_"))).collect()
    }

    #[test]
    fn a_stretch_ends_after_a_quarter_of_an_hour_of_nothing() {
        let s = |a: f64, z: f64, task: &str| Span { a: a * MIN, z: z * MIN, task: (!task.is_empty()).then(|| task.to_string()) };
        let of = |v| stretches(v).into_iter().map(|s| (s.from / MIN, s.end / MIN, s.tasks)).collect::<Vec<_>>();
        // The main ticket's own runs bridge the gap from 20 to 38, but neither start nor end a stretch.
        assert_eq!(of(vec![s(0.0, 2.0, ""), s(2.0, 20.0, "a"), s(21.0, 25.0, ""), s(38.0, 50.0, "b"), s(39.0, 45.0, "a"), s(50.0, 55.0, "")]), vec![(2.0, 50.0, 2)]);
        assert_eq!(of(vec![s(0.0, 20.0, "a"), s(35.0, 40.0, "b")]), vec![(0.0, 20.0, 1), (35.0, 40.0, 1)]);
        assert_eq!(of(vec![s(0.0, 9.0, "")]), vec![]);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_feature_gets_one_time_for_all_its_tasks_and_a_new_one_when_it_grows() {
        let (b, clock) = features();
        let main = ticket(&b, "Feature", json!({ "main": true, "status": "review" }));
        let a = task(&b, &main, "ready");
        start(&b, &a, T0);
        // One task: its own time says it all.
        b.runs.feature_times_tick();
        assert_eq!(seen(&b, &main), None);
        // A second one lined up, 10 minutes in: 40 minutes from the first one's start.
        let c = task(&b, &main, "ready");
        *clock.lock() = T0 + 10.0 * MIN;
        b.runs.feature_times_tick();
        assert_eq!(seen(&b, &main), Some((0.0, 2.0, 40.0)));
        // The first one ends and the second starts: nothing moves.
        end(&b, &a, T0, T0 + 12.0 * MIN);
        start(&b, &c, T0 + 13.0 * MIN);
        *clock.lock() = T0 + 14.0 * MIN;
        b.runs.feature_times_tick();
        assert_eq!(seen(&b, &main), Some((0.0, 2.0, 40.0)));
        // Tasks added: as long as three take, then as long as more do, from the same start.
        task(&b, &main, "ready");
        b.runs.feature_times_tick();
        assert_eq!(seen(&b, &main), Some((0.0, 3.0, 60.0)));
        // One that waits for another counts once the plan runs, as that starts it; one parked in Backlog doesn't.
        let parked = task(&b, &main, "backlog");
        b.runs.feature_times_tick();
        assert_eq!(seen(&b, &main), Some((0.0, 3.0, 60.0)));
        b.core.tickets.patch("b", &parked, obj(json!({ "waitsForStart": true }))).unwrap();
        b.core.tickets.patch("b", &main, obj(json!({ "plan": { "state": "running" } }))).unwrap();
        b.runs.feature_times_tick();
        assert_eq!(seen(&b, &main), Some((0.0, 3.0, 60.0)));
        task(&b, &main, "backlog");
        b.runs.feature_times_tick();
        assert_eq!(seen(&b, &main), Some((0.0, 4.0, 100.0)));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_stretch_that_ends_joins_the_history_and_its_time_goes() {
        let (b, clock) = features();
        let main = ticket(&b, "Feature", json!({ "main": true, "status": "review" }));
        let (a, c) = (task(&b, &main, "ready"), task(&b, &main, "ready"));
        start(&b, &a, T0);
        start(&b, &c, T0 + 1.0 * MIN);
        *clock.lock() = T0 + 2.0 * MIN;
        b.runs.feature_times_tick();
        end(&b, &a, T0, T0 + 20.0 * MIN);
        end(&b, &c, T0 + 1.0 * MIN, T0 + 30.0 * MIN);
        *clock.lock() = T0 + 14.0 * MIN;
        b.runs.feature_times_tick();
        assert!(seen(&b, &main).is_some(), "a short pause");
        *clock.lock() = T0 + 45.0 * MIN;
        b.runs.feature_times_tick();
        assert_eq!(seen(&b, &main), None);
        assert_eq!(kept(&b, 2), vec![json!({ "id": main, "at": iso(T0 + 30.0 * MIN), "ms": 1800000, "by": iso(T0 + 40.0 * MIN), "late": iso(T0 + 40.0 * MIN) })]);
        b.runs.feature_times_tick();
        assert_eq!(kept(&b, 2).len(), 1);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_restart_keeps_the_time_and_a_night_off_starts_anew() {
        let (b, clock) = features();
        let main = ticket(&b, "Feature", json!({ "main": true, "status": "review" }));
        let (a, c) = (task(&b, &main, "ready"), task(&b, &main, "ready"));
        start(&b, &a, T0);
        b.runs.feature_times_tick();
        let was = seen(&b, &main);
        assert_eq!(was, Some((0.0, 2.0, 40.0)));
        *clock.lock() = T0 + 5.0 * MIN;
        let (_core, runs) = again(&b, &clock);
        hold(&runs, &a);
        runs.feature_times_tick();
        assert_eq!(runs.get("b", &main).unwrap().get("featureTime"), get(&b, &main).get("featureTime"));
        // Eight hours later: how long the night was is no length of work.
        *clock.lock() = T0 + 480.0 * MIN;
        let (_core, runs) = again(&b, &clock);
        hold(&runs, &a);
        runs.feature_times_tick();
        let f = runs.get("b", &main).unwrap().get("featureTime").cloned().unwrap();
        assert_eq!((f["from"].as_str(), f["by"].as_str()), (Some(iso(T0 + 480.0 * MIN).as_str()), Some(iso(T0 + 520.0 * MIN).as_str())));
        assert!(kept(&b, 2).is_empty());
        let _ = c;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_history_fills_once_from_the_saved_tasks() {
        let (b, clock) = timed();
        let main = ticket(&b, "Feature", json!({ "main": true, "status": "done" }));
        for (from, to) in [(0.0, 10.0), (12.0, 30.0), (100.0, 110.0)] {
            let id = task(&b, &main, "done");
            end(&b, &id, T0 + from * MIN, T0 + to * MIN);
        }
        *clock.lock() = T0 + 600.0 * MIN;
        b.runs.fill_run_times();
        // Two tasks in a row; the third, an hour later, was on its own.
        assert_eq!(kept(&b, 2), vec![json!({ "id": main, "at": iso(T0 + 30.0 * MIN), "ms": 1800000 })]);
        b.runs.fill_run_times();
        assert_eq!(kept(&b, 2).len(), 1);
        assert!(b.runs.feature_guess("b", 2, T0).is_none(), "too few to guess from");
        // Too few with three tasks: guessed from features of any size.
        b.runs.add_runs("b", [(group(2), past(&[40.0; 9]))].into(), None);
        assert!(b.runs.feature_guess("b", 3, T0).is_some());
    }
}
