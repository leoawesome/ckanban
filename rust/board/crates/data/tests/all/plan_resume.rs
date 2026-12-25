//! A stopped feature that is resumed from "Stuck" (`start_plan`): its main ticket doesn't get the results it already had
//! again, and is still always told something. The runs themselves: `bun run practice-board feature`.

use serde_json::{Value, json};

use super::plan_unstick::{Board, board, mark_seen, state, ticket};

const DEAD_END: &str = "nothing can run; not done yet: \"Left\" (review, stopped)";

/// A main ticket whose plan is stuck, with nothing in its inbox.
fn stuck(b: &Board, reason: &str) -> String {
    let plan = json!({ "state": "stuck", "reason": reason, "wakeups": 3, "startedAt": "2026-12-25T00:00:00.000Z", "originalCount": 5, "inbox": [], "seen": {}, "retries": {}, "awaiting": null });
    ticket(b, "Main", json!({ "main": true, "status": "review", "outcome": "done", "plan": plan }))
}

fn task(b: &Board, main: &str, title: &str, status: &str, outcome: Value) -> String {
    ticket(b, title, json!({ "tool": true, "kind": "build", "parentId": main, "status": status, "outcome": outcome, "runCount": 1 }))
}

/// Four finished tasks the plan has seen, and the ids given besides.
fn four_done(b: &Board, main: &str, more: &[&str]) -> Vec<String> {
    let ids: Vec<String> = (1..=4).map(|n| task(b, main, &format!("Done {n}"), "done", json!("done"))).collect();
    let all: Vec<&str> = ids.iter().map(String::as_str).chain(more.iter().copied()).collect();
    mark_seen(b, main, &all);
    ids
}

fn plan(b: &Board, id: &str) -> Value {
    b.tickets.get("b", id).unwrap().get("plan").cloned().unwrap()
}

fn inbox(b: &Board, id: &str) -> Vec<String> {
    plan(b, id)["inbox"].as_array().unwrap().iter().map(|l| l.as_str().unwrap().to_string()).collect()
}

fn resume(b: &Board, id: &str) {
    b.f.start_plan("b", id, None, None).unwrap();
}

#[test]
fn finished_tasks_and_a_stopped_one_wake_the_main_once_with_one_line() {
    let b = board();
    let main = stuck(&b, DEAD_END);
    let left = task(&b, &main, "Left", "review", json!("stopped"));
    four_done(&b, &main, &[&left]);
    resume(&b, &main);
    let got = inbox(&b, &main);
    assert_eq!(got, [format!("The plan was resumed, but nothing can start by itself and there is no new result. Not finished: {left} \"Left\" (review, stopped)")]);
    assert_eq!(state(&b, &main), "running");
    // More passes add nothing, and the line reaches the main ticket in one wake.
    b.f.advance_plans("b");
    assert_eq!(inbox(&b, &main).len(), 1);
    let end = std::time::Instant::now() + std::time::Duration::from_secs(20);
    while plan(&b, &main)["wakeups"].as_f64() == Some(0.0) && std::time::Instant::now() < end {
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    let p = plan(&b, &main);
    assert_eq!((p["wakeups"].as_f64(), p["awaiting"].as_str(), p["inbox"].as_array().unwrap().len()), (Some(1.0), Some("event"), 0), "{p}");
    // That run over and nothing changed: stuck again where the user sees it, not another wake.
    // On a busy computer the wake's own pass may still be at it: a pass asked for meanwhile returns at once.
    let end = std::time::Instant::now() + std::time::Duration::from_secs(20);
    b.f.advance_plans("b");
    while state(&b, &main) != "stuck" && std::time::Instant::now() < end {
        std::thread::sleep(std::time::Duration::from_millis(50));
        b.f.advance_plans("b");
    }
    assert_eq!((state(&b, &main).as_str(), plan(&b, &main)["wakeups"].as_f64()), ("stuck", Some(1.0)));
}

#[test]
fn a_failed_tasks_result_comes_again_alone() {
    let b = board();
    let main = stuck(&b, "nothing can run; not done yet: \"Broke\" (review, failed)");
    let broke = task(&b, &main, "Broke", "review", json!("failed"));
    four_done(&b, &main, &[&broke]);
    resume(&b, &main);
    let got = inbox(&b, &main);
    assert_eq!(got.len(), 1, "{got:?}");
    assert!(got[0].starts_with(&format!("finished: {broke} \"Broke\"; outcome failed")), "{got:?}");
}

#[test]
fn a_new_result_during_the_stop_still_arrives() {
    let b = board();
    let main = stuck(&b, DEAD_END);
    let left = task(&b, &main, "Left", "review", json!("stopped"));
    let done = four_done(&b, &main, &[&left]);
    // One finished task ran again while the plan was stuck, and no pass has looked since.
    b.tickets.patch("b", &done[2], json!({ "runCount": 2 }).as_object().unwrap().clone()).unwrap();
    resume(&b, &main);
    let got = inbox(&b, &main);
    assert_eq!(got.len(), 1, "{got:?}");
    assert!(got[0].starts_with(&format!("finished: {} ", done[2])), "{got:?}");
}

/// The plan notes results while it is stuck: they wait in its inbox, and resuming doesn't add them a second time.
#[test]
fn a_result_noted_while_stuck_arrives_once() {
    for (outcome, status) in [("done", "done"), ("failed", "review")] {
        let b = board();
        let main = stuck(&b, "the run that plans the steps failed");
        let left = task(&b, &main, "Left", "review", json!("stopped"));
        four_done(&b, &main, &[&left]);
        b.tickets.patch("b", &main, json!({ "outcome": "failed" }).as_object().unwrap().clone()).unwrap();
        let new = task(&b, &main, "New", status, json!(outcome));
        b.f.advance_plans("b");
        assert_eq!((state(&b, &main).as_str(), inbox(&b, &main).len()), ("stuck", 1), "{outcome}");
        resume(&b, &main);
        let got = inbox(&b, &main);
        assert_eq!(got.len(), 1, "{outcome}: {got:?}");
        assert!(got[0].starts_with(&format!("finished: {new} ")), "{got:?}");
    }
}

#[test]
fn all_finished_ends_the_plan_without_a_wake() {
    let b = board();
    let main = stuck(&b, DEAD_END);
    four_done(&b, &main, &[]);
    resume(&b, &main);
    let p = plan(&b, &main);
    assert_eq!((p["state"].as_str(), p["inbox"].as_array().unwrap().len(), p["wakeups"].as_f64()), (Some("done"), 0, Some(0.0)), "{p}");
}

/// Stuck because the main ticket's own run ended badly: it may not have dealt with the results it got, so it is always
/// told, also when every task is finished or one can start.
#[test]
fn a_main_whose_own_run_ended_badly_is_told_to_go_on() {
    for (reason, how) in [
        ("the run that plans the steps failed", "failed"),
        ("the run that plans the steps stopped", "was stopped"),
        ("the run that plans the steps is blocked", "ended blocked"),
        ("the run that plans the steps hit the usage limit", "hit the usage limit"),
        (ckanban_board_data::index::attention::STUCK_ON_QUESTIONS, "ended with questions for the user"),
    ] {
        let b = board();
        let main = stuck(&b, reason);
        four_done(&b, &main, &[]);
        resume(&b, &main);
        let start = format!("The plan was resumed after your last run {how}, and there is no new result: go on from there (get_family lists the results you had). ");
        assert_eq!(inbox(&b, &main), [format!("{start}Every task is finished.")]);
        assert_eq!(state(&b, &main), "running", "it ends after that wake");
        let b = board();
        let main = stuck(&b, reason);
        four_done(&b, &main, &[]);
        let next = ticket(&b, "Next", json!({ "tool": true, "parentId": main, "status": "backlog", "mode": "auto" }));
        resume(&b, &main);
        assert_eq!(inbox(&b, &main), [format!("{start}Not finished: {next} \"Next\" (backlog)")]);
        assert_eq!(b.tickets.get("b", &next).unwrap().status, "ready");
    }
}

/// A finished group gets its last wake anyway, so no line comes before it.
#[test]
fn a_finished_group_gets_only_its_last_wake() {
    let b = board();
    let top = ticket(&b, "Top", json!({ "main": true, "status": "review" }));
    let group = stuck(&b, "the run that plans the steps failed");
    b.tickets.patch("b", &group, json!({ "main": null, "tool": true, "kind": "group", "parentId": top }).as_object().unwrap().clone()).unwrap();
    four_done(&b, &group, &[]);
    resume(&b, &group);
    let p = plan(&b, &group);
    // The stand-in run ends at once, so the plan is done after that one wake.
    assert_eq!((p["state"].as_str(), p["inbox"].as_array().unwrap().len(), p["wakeups"].as_f64()), (Some("done"), 0, Some(1.0)), "{p}");
}

/// A task that can start is the news: no line, and no old results.
#[test]
fn a_task_that_can_start_starts_without_a_line() {
    let b = board();
    let main = stuck(&b, DEAD_END);
    let next = ticket(&b, "Next", json!({ "tool": true, "parentId": main, "status": "backlog", "mode": "auto" }));
    four_done(&b, &main, &[]);
    resume(&b, &main);
    assert_eq!(inbox(&b, &main), Vec::<String>::new());
    assert_eq!(b.tickets.get("b", &next).unwrap().status, "ready");
}

/// A task that waits to be started by hand is not a dead end for the plan, which would then stay silent.
#[test]
fn a_task_waiting_for_its_start_is_named() {
    let b = board();
    let main = stuck(&b, DEAD_END);
    let held = ticket(&b, "Held", json!({ "tool": true, "parentId": main, "status": "backlog", "mode": "auto", "waitsForStart": true }));
    four_done(&b, &main, &[]);
    resume(&b, &main);
    let got = inbox(&b, &main);
    assert_eq!(got.len(), 1, "{got:?}");
    assert!(got[0].ends_with(&format!("Not finished: {held} \"Held\" (waits to be started)")), "{got:?}");
}

/// Stuck after wakes that changed nothing: that count starts again, or the resumed plan is stuck at once and the line
/// never reaches the main ticket.
#[test]
fn a_resume_after_wakes_without_progress_still_tells_the_main() {
    let b = board();
    let main = stuck(&b, "3 wakes in a row without any tool ticket changing; waiting events: x");
    let left = task(&b, &main, "Left", "review", json!("stopped"));
    let done = four_done(&b, &main, &[&left]);
    let kids: Vec<_> = done.iter().chain([&left]).map(|id| b.tickets.get("b", id).unwrap()).collect();
    let sig = ckanban_board_data::families::plan::family_sig(kids.iter().map(|k| &**k));
    let mut p = plan(&b, &main);
    p["noProgress"] = json!(2);
    p["progressSig"] = json!(sig);
    b.tickets.patch("b", &main, json!({ "plan": p }).as_object().unwrap().clone()).unwrap();
    resume(&b, &main);
    assert_eq!((state(&b, &main).as_str(), inbox(&b, &main).len()), ("running", 1));
}
