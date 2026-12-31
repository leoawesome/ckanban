//! A command job whose board is deleted, and one whose board stays.

use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde_json::{Value, json};

use super::runs_on_tests::{Board, board_with};

/// The board, what it told the user, and a running command that ends once `go` is there.
fn at_work(end: &str) -> (Board, Arc<Mutex<Vec<String>>>, String) {
    let b = board_with("no", |t| t.to_string());
    let told = Arc::new(Mutex::new(Vec::new()));
    let t = told.clone();
    b.s.set_alert(Arc::new(move |title: &str, _: &str, _: &str| t.lock().push(title.to_string())));
    // It ends by itself once the test's folder or the test is gone, so a cut-off test leaves no loop behind.
    let command = format!("while [ ! -f '{0}/go' ]; do [ -d '{0}' ] && kill -0 $PPID 2>/dev/null || exit 1; sleep 0.02; done; {end}", b.d.path().display());
    // Scheduled by a ticket that is gone: its failure is an alert.
    let input = json!({ "name": "Sanding", "at": "2099-01-01 10:00", "action": { "kind": "command", "command": command } });
    let j = b.s.create_job("b", input.as_object().unwrap(), Some("t_gone"), None, None).unwrap();
    let id = j["id"].as_str().unwrap().to_string();
    b.s.run_job_now("b", &id, None).unwrap();
    (b, told, id)
}

fn ended(b: &Board) {
    let end = Instant::now() + Duration::from_secs(20);
    while !b.s.running_jobs("b").is_empty() {
        assert!(Instant::now() < end, "the command didn't end");
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_command_that_ends_after_its_board_was_deleted_writes_and_tells_nothing() {
    for end in ["exit 0", "exit 3"] {
        let (b, told, id) = at_work(end);
        assert_eq!(b.s.running_jobs("b"), [json!({ "kind": "job", "title": "Sanding", "board": "b", "id": id, "carriesOn": false })]);
        std::fs::remove_dir_all(b.d.path().join("profiles/b")).unwrap();
        std::fs::write(b.d.path().join("go"), "").unwrap();
        ended(&b);
        assert!(!b.d.path().join("profiles/b").exists(), "{end}");
        assert_eq!(*told.lock(), Vec::<String>::new(), "{end}");
    }
    // The same failure on a board that is still there is told.
    let (b, told, _) = at_work("exit 3");
    std::fs::write(b.d.path().join("go"), "").unwrap();
    ended(&b);
    assert_eq!(*told.lock(), ["Scheduled job 'Sanding' failed"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_command_stopped_for_a_deletion_is_cancelled_without_an_alert() {
    let (b, told, id) = at_work("exit 0");
    let end = Instant::now() + Duration::from_secs(20);
    while !b.s.running_jobs("b").is_empty() {
        assert!(Instant::now() < end);
        b.s.stop_board("b");
        std::thread::sleep(Duration::from_millis(10));
    }
    let j = Value::Object(b.s.get_job("b", &id).unwrap());
    assert_eq!((j["state"].as_str(), j["result"]["message"].as_str()), (Some("cancelled"), Some("stopped because its board was being deleted")));
    assert!(told.lock().is_empty());
}
