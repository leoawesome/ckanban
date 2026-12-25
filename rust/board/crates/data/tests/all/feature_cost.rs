//! The board's first answer after a start asks for the cost of the tickets whose card shows one, never for a whole
//! feature's: each cost reads that ticket's run log, hundreds of MB under finished features.

use serde_json::{Map, Value, json};

use super::plan_unstick::{board, ticket};

#[test]
fn the_board_list_reads_no_cost_of_a_finished_features_tasks() {
    let b = board();
    let main = ticket(&b, "Main", json!({ "main": true, "status": "done", "outcome": "done" }));
    for n in 0..3 {
        ticket(&b, &format!("Task {n}"), json!({ "tool": true, "parentId": main, "status": "done", "outcome": "done" }));
    }
    let open = ticket(&b, "Open", json!({ "status": "review", "outcome": "done" }));
    let (_, v) = b.reads.ticket_list("b", &Map::new(), "");
    let of = |id: &str| v.as_array().unwrap().iter().find(|t| t["id"] == id).cloned().unwrap();
    assert_eq!(*b.live.cost_of.lock().unwrap(), [open.clone()]);
    assert_eq!((&of(&open)["costUsd"], &of(&main)["costUsd"]), (&json!(1.5), &Value::Null));
    let card = &of(&main)["familyCard"];
    assert_eq!((&card["tasksDone"], card.get("costUsd")), (&json!(3), None), "{card}");
}
