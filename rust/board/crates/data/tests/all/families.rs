//! The R2b family rules, plan engine and feature status against Bun's answers (`tests/fixtures/families.json`; `UPDATE_RUST_FIXTURES=1` records new ones, see `fixture_update`): every case's output, as JSON text, must equal Bun's.

use std::sync::Arc;

use ckanban_board_data::families::plan::{children, family_sig, finished_line, plan_problem, plan_step, progress_step, wake_table};
use ckanban_board_data::families::rules::{Moved, fit_parent, is_feature, level_of, link_problem, next_round_title};
use ckanban_board_data::families::status::{SubFacts, apply_patch, clip_text, status_facts, status_markdown};
use ckanban_board_data::index::store::BoardList;
use ckanban_board_data::index::ticket::Tk;
use serde_json::{Map, Value, json};

use crate::fixture_update::{record, updating};

fn doc() -> Value {
    let text = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/families.json")).expect("fixture file");
    ckanban_board_data::runs::js::parse(&text).expect("fixture JSON")
}

fn tks(v: &Value) -> Vec<Arc<Tk>> {
    v.as_array().unwrap().iter().map(|t| Arc::new(Tk::from_json(t.as_object().unwrap().clone(), false))).collect()
}

fn board() -> BoardList {
    BoardList::new("b", tks(&doc()["board"]), 1)
}

/// JSON text as `JSON.stringify` writes it (`undefined` for None).
fn j(v: Option<Value>) -> String {
    match v {
        None => "undefined".into(),
        Some(v) => ckanban_board_data::runs::js::stringify(&v),
    }
}

fn check(group: &str, f: impl Fn(&Value) -> String) {
    let d = doc();
    let cases = d["groups"][group].as_array().unwrap_or_else(|| panic!("group {group}"));
    assert!(!cases.is_empty());
    let bad: Vec<String> = cases
        .iter()
        .enumerate()
        .filter_map(|(i, c)| {
            let got = f(c);
            let want = c["expect"].as_str().unwrap();
            if got != want && updating() {
                record("families.json", &format!("/groups/{group}/{i}/expect"), &got.into());
                return None;
            }
            (got != want).then(|| format!("{c}\n  rust: {got}\n  bun:  {want}"))
        })
        .collect();
    assert!(bad.is_empty(), "{} of {} {group} cases differ:\n{}", bad.len(), cases.len(), bad.join("\n"));
}

fn s(v: &Value) -> Option<String> {
    v.as_str().map(str::to_string)
}

#[test]
fn link_problem_cases() {
    let b = board();
    check("linkProblem", |c| {
        let m = &c["moved"];
        let moved = Moved { id: m["id"].as_str().unwrap(), title: m["title"].as_str().unwrap(), main: m["main"].as_bool() };
        j(Some(link_problem(&b, &moved, c["parent"].as_str().unwrap(), c["subtree"] == true).map(Value::from).unwrap_or(Value::Null)))
    });
}

#[test]
fn levels_fits_rounds_features() {
    let b = board();
    check("fitParent", |c| j(Some(fit_parent(&b, c["id"].as_str().unwrap()).into())));
    check("levelOf", |c| j(Some(level_of(&b, c["id"].as_str().unwrap()).into())));
    check("nextRoundTitle", |c| j(Some(next_round_title(&b, c["top"].as_str()).into())));
    check("isFeature", |c| j(Some(is_feature(&b, b.get(c["id"].as_str().unwrap()).unwrap()).into())));
}

#[test]
fn sig_table_lines_progress() {
    let b = board();
    check("familySig", |c| {
        let top = c["top"].as_str().unwrap();
        let rows = b.tickets.iter().filter(|t| t.id == top || t.part_of.as_deref() == Some(top) || t.parent_id.as_deref() == Some(top)).map(|t| &**t);
        j(Some(family_sig(rows).into()))
    });
    check("wakeTable", |c| {
        let p = c["parent"].as_str().unwrap();
        let mut kids = children(&b, p);
        kids.extend(b.tickets.iter().filter(|t| t.part_of.as_deref() == Some(p) && t.parent_id.is_none()).cloned());
        let running: Vec<String> = c["running"].as_array().unwrap().iter().filter_map(s).collect();
        j(Some(wake_table(&kids, &b, &|id| running.iter().any(|r| r == id)).into()))
    });
    check("finishedLine", |c| {
        let t = b.get(c["id"].as_str().unwrap()).unwrap();
        j(Some(finished_line(t, c["summary"].as_str().unwrap(), c["report"].as_str()).into()))
    });
    check("progressStep", |c| {
        let (sig, n, stuck) = progress_step(c["plan"].as_object().unwrap(), c["sig"].as_str().unwrap());
        j(Some(json!({ "progressSig": sig, "noProgress": ckanban_core::jsnum::num(n), "stuck": stuck })))
    });
}

#[test]
fn plans() {
    check("planProblem", |c| j(Some(plan_problem(&tks(&c["kids"])).map(Value::from).unwrap_or(Value::Null))));
    check("planStep", |c| {
        let kids = tks(&c["kids"]);
        let running: Vec<String> = c["running"].as_array().unwrap().iter().filter_map(s).collect();
        let st = plan_step(
            c["plan"].as_object().unwrap(),
            &kids,
            &|id| running.iter().any(|r| r == id),
            &|t| s(&c["waiting"][&t.id]),
            &|t| s(&c["summary"][&t.id]).unwrap_or_default(),
            &|_| None,
        );
        let events: Vec<Value> = st.events.iter().map(|e| json!({ "childId": e.child_id, "sig": e.sig, "line": e.line, "result": e.result })).collect();
        let wait: Vec<Value> = st.user_wait.iter().map(|(id, reason)| json!({ "id": id, "reason": reason })).collect();
        j(Some(json!({
            "start": st.start, "events": events, "allComplete": st.all_complete, "active": st.active,
            "awaitingMerge": st.awaiting_merge, "deadEnd": st.dead_end, "userWait": wait,
        })))
    });
}

#[test]
fn status() {
    check("clipText", |c| j(Some(clip_text(c["s"].as_str().unwrap(), c["max"].as_u64().unwrap() as usize).into())));
    check("applyPatch", |c| {
        let patch: Vec<(String, Option<String>)> =
            c["patch"].as_object().unwrap().iter().filter(|(k, _)| *k != "prNotes").map(|(k, v)| (k.clone(), s(v))).collect();
        let notes: Option<Vec<(String, Option<String>)>> = c["patch"]["prNotes"].as_object().map(|n| n.iter().map(|(k, v)| (k.clone(), s(v))).collect());
        j(Some(Value::Object(apply_patch(c["saved"].as_object().cloned(), &patch, notes.as_deref(), "NOW", "SIG"))))
    });
    let b = board();
    check("status", |c| {
        let top = c["top"].as_str().unwrap();
        let needs: Vec<String> = c["needsYou"].as_array().unwrap().iter().filter_map(s).collect();
        let notes = c["prNotes"].as_object().cloned().unwrap_or_default();
        let subs = c["subs"].clone();
        let f = status_facts(&b, top, &|t| needs.contains(&t.id), &notes, &|t| SubFacts {
            working: subs[&t.id]["working"] == true,
            headline: s(&subs[&t.id]["headline"]),
        });
        let saved: Option<Map<String, Value>> = c["saved"].as_object().cloned();
        let t = b.get(top).unwrap();
        let md = status_markdown(&t.id, &t.title, saved.as_ref(), &f);
        j(Some(json!({ "facts": f, "markdown": md })))
    });
}

// Bug t_20261223_y0zm: a finished task with a pull request counted as waiting for its merge for ever, so a plan with
// only a failed or blocked task left never said "Stuck".
#[test]
fn a_finished_task_with_a_pull_request_doesnt_hide_a_stuck_plan() {
    let pr = "https://github.com/o/r/pull/1";
    let step = |done: Value, left: Value| {
        let kids = tks(&json!([done, left]));
        let plan = json!({ "state": "running", "seen": { "a": format!("1:done:{pr}"), "b": format!("1:{}:", left["outcome"].as_str().unwrap()) } });
        plan_step(plan.as_object().unwrap(), &kids, &|_| false, &|_| None, &|_| String::new(), &|_| None)
    };
    let task = |id: &str, status: &str, outcome: &str| json!({ "id": id, "title": id, "status": status, "tool": true, "runCount": 1, "outcome": outcome });
    let mut merged = task("a", "done", "done");
    merged["prUrl"] = pr.into();
    for outcome in ["failed", "blocked"] {
        let s = step(merged.clone(), task("b", "review", outcome));
        assert_eq!(s.awaiting_merge, 0);
        assert_eq!(s.dead_end, Some(format!("nothing can run; not done yet: \"b\" (review, {outcome})")));
    }
    // Its pull request is still open: the plan waits for it, as before.
    let mut open = merged;
    open["status"] = "review".into();
    let s = step(open, task("b", "review", "failed"));
    assert_eq!((s.awaiting_merge, s.dead_end), (1, None));
}

// Round 34: a problem a loose test found stayed under "Broken" for ever, also after its repair.
/// The titles under "Broken" (in `status.md` too) of a feature with these tasks (hours of one day; `end` 0: no run ended yet).
fn broken(tasks: Value) -> Vec<String> {
    let at = |h: &Value| format!("2026-12-24T{:02}:00:00.000Z", h.as_u64().unwrap());
    let mut all = vec![json!({ "id": "m", "title": "Shop", "status": "review", "main": true, "createdAt": at(&json!(0)) })];
    for t in tasks.as_array().unwrap() {
        let mut t = t.clone();
        t["title"] = t["id"].clone();
        t["tool"] = true.into();
        if t["parentId"].is_null() {
            t["parentId"] = "m".into();
        }
        t["createdAt"] = at(&t["made"]).into();
        if t["end"] != 0 {
            t["runEndedAt"] = at(&t["end"]).into();
        }
        all.push(t);
    }
    let b = BoardList::new("b", tks(&all.into()), 1);
    let f = status_facts(&b, "m", &|_| false, &Map::new(), &|_| SubFacts { working: false, headline: None });
    let md = status_markdown("m", "Shop", None, &f);
    let titles: Vec<String> = f["broken"].as_array().unwrap().iter().map(|x| s(&x["title"]).unwrap()).collect();
    assert_eq!(md.contains("## Broken"), !titles.is_empty(), "{md}");
    titles
}
fn test_task(id: &str, made: u64, end: u64, verdict: &str) -> Value {
    json!({ "id": id, "kind": "test", "status": "done", "outcome": "done", "verdict": verdict, "made": made, "end": end })
}
fn fix(made: u64, end: u64, status: &str, outcome: Value) -> Value {
    json!({ "id": "t_fix", "kind": "fix", "status": status, "outcome": outcome, "made": made, "end": end })
}

#[test]
fn a_repaired_problem_leaves_broken_and_one_nobody_repaired_stays() {
    let found = test_task("t_find", 1, 3, "problem");
    assert_eq!(broken(json!([found])), ["t_find"]);
    // A fix made after it and done.
    assert!(broken(json!([found, fix(4, 5, "done", json!("done"))])).is_empty());
    // Still working, waiting, stopped (also closed by hand), failed, or finished but not in Done.
    for (status, outcome, end) in [("in_progress", Value::Null, 0), ("backlog", Value::Null, 0), ("done", json!("stopped"), 5), ("review", json!("done"), 5)] {
        assert_eq!(broken(json!([found, fix(4, end, status, outcome)])), ["t_find"], "{status}");
    }
    assert_eq!(broken(json!([found, fix(4, 5, "review", json!("failed"))])), ["t_find", "t_fix"]);
    // A build or a passed test after it is no repair.
    let mut build = fix(4, 5, "done", json!("done"));
    build["kind"] = "build".into();
    assert_eq!(broken(json!([found, build, test_task("t_ok", 4, 5, "passed")])), ["t_find"]);
}

#[test]
fn a_fix_made_before_the_problem_was_found_counts_only_when_it_names_the_test_or_waits_for_it() {
    let found = test_task("t_find", 1, 3, "problem");
    let early = fix(2, 5, "done", json!("done"));
    assert_eq!(broken(json!([found, early])), ["t_find"]);
    let with = |k: &str, v: Value| {
        let mut f = early.clone();
        f[k] = v;
        f
    };
    assert!(broken(json!([found, with("body", json!("Repair what t_find finds."))])).is_empty());
    assert!(broken(json!([found, with("dependsOn", json!(["t_find"]))])).is_empty());
    let mut keyed = found.clone();
    keyed["planKey"] = "check".into();
    assert!(broken(json!([keyed, with("dependsOn", json!(["check"]))])).is_empty());
    // It ended before the test did: it can't have repaired what the test found.
    let mut over = with("dependsOn", json!(["t_find"]));
    over["end"] = 2.into();
    assert_eq!(broken(json!([found, over])), ["t_find"]);
}

#[test]
fn a_problem_found_after_the_repair_stays_and_a_round_keeps_its_own_rule() {
    let (first, again) = (test_task("t_find", 1, 3, "problem"), test_task("t_again", 6, 7, "problem"));
    assert_eq!(broken(json!([first, fix(4, 5, "done", json!("done")), again])), ["t_again"]);
    // In the newest testing round a problem stays until the next round, repaired or not.
    let round = json!({ "id": "t_round", "kind": "round", "status": "backlog", "made": 1, "end": 0 });
    let mut inside = first;
    inside["parentId"] = "t_round".into();
    assert_eq!(broken(json!([round, inside, fix(4, 5, "done", json!("done"))])), ["t_find"]);
}

// Round 18: a task has no card, so the ideas it left alone reach its main ticket in the "finished" line.
const NOTICED: &str = "; noticed but left alone: ";

/// The finished line of a task whose newest run ended at 12:00, with these ideas (`[at, title, why]`).
fn line_with_ideas(ideas: Value) -> String {
    let ideas: Vec<Value> = ideas.as_array().unwrap().iter().map(|i| json!({ "id": "i", "at": i[0], "title": i[1], "why": i[2] })).collect();
    let mut t = json!({ "id": "t_1", "title": "Build", "status": "done", "tool": true, "runCount": 2, "outcome": "done", "runEndedAt": "2026-12-24T12:00:00.000Z" });
    if !ideas.is_empty() {
        t["ideas"] = ideas.into();
    }
    finished_line(&tks(&json!([t]))[0], "Built it.", Some("/r/report.md"))
}

const PLAIN_LINE: &str = "finished: t_1 \"Build\"; outcome done; summary: Built it.; report: /r/report.md";
/// `once.rs` writes `runEndedAt` first and the ideas a moment later.
const NEW: &str = "2026-12-24T12:00:00.350Z";
const OLD: &str = "2026-12-24T09:00:00.000Z";

#[test]
fn a_finished_line_without_ideas_stays_as_it_was() {
    assert_eq!(line_with_ideas(json!([])), PLAIN_LINE);
}

#[test]
fn a_finished_line_names_the_ideas_of_its_newest_run() {
    let got = line_with_ideas(json!([[OLD, "Old one", "Said before."], [NEW, "Fix the clock", "It shows UTC."], ["2026-12-24T12:00:00.000Z", "Split the page", ""]]));
    assert_eq!(got, format!("{PLAIN_LINE}{NOTICED}1) Fix the clock: It shows UTC. 2) Split the page"));
}

#[test]
fn a_finished_line_never_repeats_an_earlier_runs_ideas() {
    assert_eq!(line_with_ideas(json!([[OLD, "Old one", "Said before."], [OLD, "Old two", "Said before."]])), PLAIN_LINE);
    // No run end on the ticket: which run left them isn't known.
    let t = json!({ "id": "t_1", "title": "Build", "status": "done", "outcome": "done", "ideas": [{ "id": "i", "at": NEW, "title": "A", "why": "b" }] });
    assert_eq!(finished_line(&tks(&json!([t]))[0], "Built it.", Some("/r/report.md")), PLAIN_LINE);
}

#[test]
fn a_finished_line_names_five_ideas_at_most() {
    let got = line_with_ideas((1..=6).map(|n| json!([NEW, format!("Idea {n}"), "Why."])).collect());
    assert!(got.ends_with("4) Idea 4: Why. 5) Idea 5: Why."), "{got}");
}

#[test]
fn a_finished_line_cuts_long_ideas_between_characters() {
    let len = |s: &str| s.encode_utf16().count();
    // One long reason: cut at 200, never inside a character.
    let got = line_with_ideas(json!([[NEW, "Long", "é😀".repeat(400)], [NEW, "Next", "Short."]]));
    let ideas = got.split_once(NOTICED).expect("ideas").1;
    let (why, next) = ideas.strip_prefix("1) Long: ").unwrap().split_once("… ").unwrap();
    assert!((195..200).contains(&len(why)), "{}", len(why));
    assert_eq!(next, "2) Next: Short.");
    // Five long ones: all of it stays within 1,200.
    let got = line_with_ideas((0..5).map(|_| json!([NEW, "😀".repeat(119), "é😀".repeat(400)])).collect());
    let all = len(got.strip_prefix(PLAIN_LINE).unwrap());
    assert!((1190..=1200).contains(&all) && got.ends_with('…'), "{all}");
}

#[test]
fn a_finished_line_with_ideas_is_one_line() {
    let got = line_with_ideas(json!([[NEW, "Two\nlines", " First.\r\n\n\tSecond.  Third.\n"]]));
    assert_eq!(got, format!("{PLAIN_LINE}{NOTICED}1) Two lines: First. Second. Third."));
}
