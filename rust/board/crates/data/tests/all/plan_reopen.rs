//! A task's run ends after its main ticket's plan is done: the plan opens again for a result it hasn't seen
//! (`advance_after_run`), and stays closed in every other case. The wake itself: test/contract/task-runs-again.test.ts.

use serde_json::{Value, json};

use super::plan_unstick::{Board, board, mark_seen, obj, state, ticket};

/// A main ticket whose plan is done and has seen its one finished task; `main` and `task` add fields.
fn finished(b: &Board, main: Value, task: Value) -> (String, String) {
    let plan = json!({ "state": "done", "wakeups": 1, "startedAt": "2026-12-15T00:00:00.000Z", "finishedAt": "2026-12-15T01:00:00.000Z", "originalCount": 1, "inbox": [], "seen": {}, "awaiting": null, "noProgress": 2, "progressSig": "same" });
    let m = ticket(b, "Main", json!({ "main": true, "status": "review", "outcome": "done", "plan": plan }));
    b.tickets.patch("b", &m, obj(main)).unwrap();
    let t = ticket(b, "Task", json!({ "tool": true, "kind": "build", "parentId": m, "status": "done", "outcome": "done", "runCount": 1 }));
    b.tickets.patch("b", &t, obj(task)).unwrap();
    mark_seen(b, &m, &[&t]);
    (m, t)
}

fn ran(b: &Board, id: &str, fields: Value) {
    b.tickets.patch("b", id, obj(json!({ "runCount": 2 }))).unwrap();
    b.tickets.patch("b", id, obj(fields)).unwrap();
}

fn plan(b: &Board, id: &str) -> Value {
    b.tickets.get("b", id).unwrap().get("plan").cloned().unwrap()
}

#[test]
fn a_new_result_opens_the_done_plan_with_one_event() {
    let b = board();
    let (m, t) = finished(&b, json!({}), json!({}));
    ran(&b, &t, json!({}));
    b.f.advance_plans("b");
    assert_eq!(state(&b, &m), "done", "a plain pass leaves a done plan alone");
    b.f.advance_after_run("b", &t, true);
    let p = plan(&b, &m);
    assert_eq!((p["state"].as_str(), p["inbox"].as_array().unwrap().len(), p["noProgress"].as_f64()), (Some("running"), 1, Some(0.0)), "{p}");
    // The same end again (another pass, the plan already open) adds nothing.
    b.f.advance_after_run("b", &t, true);
    assert_eq!(plan(&b, &m)["inbox"].as_array().unwrap().len(), 1);
}

#[test]
fn a_run_the_mains_ai_started_keeps_the_no_progress_count() {
    let b = board();
    let (m, t) = finished(&b, json!({}), json!({}));
    ran(&b, &t, json!({}));
    b.f.advance_after_run("b", &t, false);
    assert_eq!(plan(&b, &m)["noProgress"].as_f64(), Some(2.0));
}

#[test]
fn a_seen_or_unfinished_result_leaves_it_closed() {
    let b = board();
    let (m, t) = finished(&b, json!({}), json!({}));
    b.f.advance_after_run("b", &t, true);
    assert_eq!(state(&b, &m), "done", "nothing new");
    ran(&b, &t, json!({ "status": "review", "outcome": "stopped" }));
    b.f.advance_after_run("b", &t, true);
    assert_eq!(state(&b, &m), "done", "stopped by the user");
}

#[test]
fn a_main_ticket_in_done_or_backlog_stays_quiet() {
    for status in ["done", "backlog"] {
        let b = board();
        let (m, t) = finished(&b, json!({ "status": status }), json!({}));
        ran(&b, &t, json!({ "outcome": "blocked", "status": "review" }));
        b.f.advance_after_run("b", &t, true);
        assert_eq!(state(&b, &m), "done", "{status}");
        assert_eq!(b.tickets.get("b", &m).unwrap().status, status);
    }
}

#[test]
fn a_schedules_task_keeps_its_own_rule() {
    for (end, status, want) in [("done", "done", "done"), ("needs_input", "review", "running"), ("blocked", "review", "running")] {
        let b = board();
        let (m, t) = finished(&b, json!({}), json!({ "scheduleId": "s_1" }));
        ran(&b, &t, json!({ "outcome": end, "status": status }));
        b.f.advance_after_run("b", &t, true);
        assert_eq!(state(&b, &m), want, "{end}");
    }
}

/// The user marked the plan done with a task left in Backlog: another task's run must not start it.
#[test]
fn work_left_in_backlog_is_not_started() {
    let b = board();
    let (m, t) = finished(&b, json!({}), json!({}));
    let left = ticket(&b, "Left", json!({ "tool": true, "kind": "build", "parentId": m, "status": "backlog", "mode": "auto" }));
    ran(&b, &t, json!({}));
    b.f.advance_after_run("b", &t, true);
    assert_eq!(state(&b, &m), "done");
    assert_eq!(b.tickets.get("b", &left).unwrap().status, "backlog");
}

/// Only the family of the ticket that ran: another main ticket with a result it never heard of sleeps on.
#[test]
fn other_finished_plans_are_left_alone() {
    let b = board();
    let (_, t) = finished(&b, json!({}), json!({}));
    let (old, old_task) = finished(&b, json!({}), json!({}));
    ran(&b, &old_task, json!({}));
    ran(&b, &t, json!({}));
    b.f.advance_after_run("b", &t, true);
    assert_eq!(state(&b, &old), "done");
}
