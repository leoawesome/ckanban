//! The guard against tickets that start each other forever (`Who::start_by`): a main ticket and its tasks may write
//! each other many times, unrelated tickets twice, and a real loop ends in both cases.

use std::sync::Arc;

use ckanban_board_data::api::StandIn;
use ckanban_board_data::bus::Bus;
use ckanban_board_data::index::Index;
use ckanban_board_data::runloop::live_pass::{Live, Seat};
use ckanban_board_data::tickets::rights::{Caller, Who};
use ckanban_board_data::tickets::writer::Tickets;
use serde_json::{Value, json};

struct Board {
    _d: tempfile::TempDir,
    tickets: Arc<Tickets>,
}

/// Main ticket t_m with tasks t_0..t_5 (t_5 below t_0), and t_x, t_y on their own.
fn board() -> Board {
    let d = tempfile::tempdir().unwrap();
    let root = d.path().join("data");
    std::fs::create_dir_all(root.join("profiles/b/tickets")).unwrap();
    let profile = json!({ "name": "B", "slug": "b", "path": d.path(), "createdAt": "2026-11-01T00:00:00.000Z" });
    std::fs::write(root.join("profiles/b/profile.json"), profile.to_string()).unwrap();
    let ticket = |id: &str, more: &str| {
        let dir = root.join("profiles/b/tickets").join(id);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("ticket.md"), format!("---\nid: {id}\ntitle: {id}\nmode: auto\norder: 0\nupdatedAt: \"2026-11-01T00:00:00.000Z\"\nstatus: review\ncreatedAt: \"2026-11-01T00:00:00.000Z\"\n{more}---\n\nx\n")).unwrap();
    };
    ticket("t_m", "main: true\n");
    for i in 0..5 {
        ticket(&format!("t_{i}"), "tool: true\npartOf: t_m\n");
    }
    ticket("t_5", "tool: true\npartOf: t_0\n");
    ticket("t_x", "");
    ticket("t_y", "");
    let tickets = Tickets::new(Index::new(&root), Arc::new(Bus::new()), Arc::new(StandIn), Arc::new(|s: &str| s.to_string()));
    Board { _d: d, tickets }
}

impl Board {
    /// `from`'s run writes to `to`, which starts it.
    fn write(&self, from: &str, to: &str) -> Result<(), String> {
        let live = Live { board: "b".into(), id: from.into(), seat: Seat::Run, named: false };
        let who = Who { tickets: &self.tickets, hooks: self.tickets.hooks() };
        who.starting(Caller { live: Some(&live), ..Default::default() }, "b", to, false, || Ok(())).map_err(|(status, why)| {
            assert_eq!(status, 409);
            assert!(why.contains("keep starting each other"), "{why}");
            why
        })
    }
    /// How many messages go through when they go round `ring` until the guard steps in.
    fn rounds(&self, ring: &[&str]) -> usize {
        (0..1000).find(|i| self.write(ring[i % ring.len()], ring[(i + 1) % ring.len()]).is_err()).expect("an endless loop must end")
    }
    fn chain(&self, id: &str) -> Vec<Value> {
        self.tickets.get("b", id).and_then(|t| t.get("startedBy")?.get("chain")?.as_array().cloned()).unwrap_or_default()
    }
}

#[test]
fn a_later_task_may_still_write_to_its_main_ticket() {
    let b = board();
    for task in ["t_0", "t_1", "t_2", "t_3", "t_4"] {
        b.write("t_m", task).unwrap();
        b.write(task, "t_m").unwrap();
    }
    // Tasks may write each other too, at any depth of the family.
    b.write("t_m", "t_5").unwrap();
    b.write("t_5", "t_0").unwrap();
    b.write("t_0", "t_m").unwrap();
}

#[test]
fn an_endless_exchange_in_one_family_ends() {
    let two = board().rounds(&["t_m", "t_0"]);
    assert!((40..=100).contains(&two), "{two}");
    // Also when it goes round so many tickets that none of them comes back often.
    let b = board();
    let six = b.rounds(&["t_m", "t_0", "t_1", "t_2", "t_3", "t_5"]);
    assert!((40..=120).contains(&six), "{six}");
    assert!(b.chain("t_m").len() <= 100, "the saved chain stays short");
}

#[test]
fn unrelated_tickets_keep_two_rounds() {
    assert_eq!(board().rounds(&["t_x", "t_y"]), 3);
    // One ticket outside the family is enough.
    assert_eq!(board().rounds(&["t_m", "t_x"]), 3);
    assert_eq!(board().rounds(&["t_m", "t_0", "t_x"]), 5);
}
