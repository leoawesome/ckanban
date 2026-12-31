//! Tracking only: a tracked ticket makes the helper alert only when it asks the user something or fails, once; a follow-up
//! that comes due alerts once too; turning tracking off shows what it waits on without replaying an alert for it.

use std::collections::HashSet;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use ckanban_board_helper::bus::{Bus, BusEvent};
use ckanban_board_helper::helper::Helper;
use ckanban_board_helper::helper::board::{Facts, HelperBoard};
use ckanban_board_helper::helper::channels::Sender;
use ckanban_board_helper::helper::runner::SideFn;
use ckanban_board_helper::helper::waits::NewWait;
use ckanban_board_helper::index::store::BoardList;
use ckanban_board_helper::index::ticket::Tk;
use ckanban_board_helper::runs::side_call::SideCallResult;
use futures_util::future::BoxFuture;
use parking_lot::Mutex;
use serde_json::{Value, json};

/// A board whose one ticket the test rewrites.
struct Board {
    ticket: Mutex<Value>,
}

impl Board {
    fn tk(&self) -> Arc<Tk> {
        Arc::new(Tk::from_json(self.ticket.lock().as_object().unwrap().clone(), false))
    }
}

impl HelperBoard for Board {
    fn ticket(&self, _: &str, id: &str) -> Option<Arc<Tk>> {
        (id == "t1").then(|| self.tk())
    }
    fn list(&self, slug: &str) -> Arc<BoardList> {
        Arc::new(BoardList::new(slug, vec![self.tk()], 0))
    }
    fn profiles(&self) -> Vec<(String, String)> {
        vec![("p".into(), "Product".into())]
    }
    fn has_profile(&self, slug: &str) -> bool {
        slug == "p"
    }
    fn board_name(&self, _: &str) -> String {
        "Product".into()
    }
    fn session(&self, _: &str) -> Option<Value> {
        None
    }
    fn running(&self, _: &str, _: &str) -> bool {
        false
    }
    fn host(&self, _: &str, _: &str) -> Option<Value> {
        None
    }
    fn schedule_ids(&self, _: &str) -> HashSet<String> {
        HashSet::new()
    }
    fn has_checkin(&self, _: &str) -> bool {
        false
    }
    fn add_comment(&self, _: &str, _: &str, _: &str) {}
    fn base_url(&self) -> String {
        "http://localhost:4000".into()
    }
}

struct NoSend;
impl Sender for NoSend {
    fn send(&self, _: Value, _: Vec<String>) -> BoxFuture<'static, Result<Vec<Value>, String>> {
        Box::pin(async { Ok(vec![]) })
    }
    fn facts(&self) -> BoxFuture<'static, Facts> {
        Box::pin(async { Facts::default() })
    }
}

struct Rig {
    h: Arc<Helper>,
    board: Arc<Board>,
    clock: Arc<AtomicU64>,
    dir: std::path::PathBuf,
}

impl Drop for Rig {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

const ON: &str = "2026-12-01T00:00:00.000Z";

impl Rig {
    fn new(name: &str, ticket: Value) -> Rig {
        let dir = std::env::temp_dir().join(format!("helper-tracking-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let start = ckanban_core::time::parse_date("2026-12-10T03:00:00.000Z").unwrap();
        let clock = Arc::new(AtomicU64::new(start as u64));
        let c = clock.clone();
        let now: Arc<dyn Fn() -> f64 + Send + Sync> = Arc::new(move || c.load(Ordering::SeqCst) as f64);
        let board = Arc::new(Board { ticket: Mutex::new(ticket) });
        let side: SideFn = Arc::new(|_| Box::pin(async { SideCallResult::Err { error: "no reply".into(), cost_usd: None } }));
        let h = Helper::with_clock(&dir, board.clone(), Arc::new(NoSend), side, Arc::new(Bus::new()), None, now);
        h.watch.stock_take();
        Rig { h, board, clock, dir }
    }

    /// The ticket changes (as its file would), then the watcher looks until the change has settled: what it routes.
    fn change(&self, patch: Value) -> Vec<String> {
        self.waits(patch).into_iter().map(|w| w.kind).collect()
    }

    fn waits(&self, patch: Value) -> Vec<NewWait> {
        {
            let mut t = self.board.ticket.lock();
            for (k, v) in patch.as_object().unwrap() {
                t[k] = v.clone();
            }
        }
        let t = self.board.ticket.lock().clone();
        self.h.watch.on_event(&Arc::new(BusEvent::new(json!({ "type": "ticket.updated", "profile": "p", "ticket": t }))));
        let mut fired = self.h.watch.look();
        self.clock.fetch_add(6_000, Ordering::SeqCst);
        fired.extend(self.h.watch.look());
        fired
    }
}

fn quiet_ticket() -> Value {
    json!({ "id": "t1", "title": "Kitchen quote", "status": "in_progress", "createdAt": "2026-11-28T10:00:00.000Z", "updatedAt": "2026-11-28T10:00:00.000Z" })
}

#[test]
fn an_untracked_ticket_still_alerts() {
    let rig = Rig::new("control", quiet_ticket());
    assert_eq!(rig.change(json!({ "status": "review", "lastRunAt": "2026-12-10T03:00:00.000Z" })), vec!["review"]);
}

#[test]
fn a_tracked_ticket_stays_quiet_through_every_change() {
    let rig = Rig::new("quiet", quiet_ticket());
    let on = json!({ "on": true, "since": ON });
    assert!(rig.change(json!({ "tracking": on })).is_empty());
    for p in [
        json!({ "status": "review", "lastRunAt": "2026-12-10T03:00:00.000Z" }),
        json!({ "title": "Kitchen quote (confirmed)", "body": "Installation on the 20th" }),
        json!({ "outcome": "done", "runEndedAt": "2026-12-10T04:00:00.000Z" }),
        json!({ "outcome": "stopped", "status": "planning" }),
        json!({ "status": "done" }),
        json!({ "status": "review", "outcome": "done" }),
    ] {
        assert!(rig.change(p.clone()).is_empty(), "{p}");
    }
}

#[test]
fn what_a_tracked_ticket_asks_alerts_once_and_the_answer_makes_it_quiet_again() {
    let rig = Rig::new("asks", quiet_ticket());
    rig.change(json!({ "tracking": { "on": true, "since": ON }, "status": "review" }));
    let asked = json!({ "outcome": "needs_input", "runEndedAt": "2026-12-10T04:00:00.000Z" });
    assert_eq!(rig.change(asked), vec!["questions"]);
    for p in [json!({ "title": "Kitchen, new price" }), json!({ "tracking": { "on": true, "since": ON, "seenAt": "2026-12-10T04:05:00.000Z" } })] {
        assert!(rig.change(p.clone()).is_empty(), "once: {p}");
    }
    // Answered: the run it started ends without a question.
    assert!(rig.change(json!({ "outcome": null, "status": "in_progress" })).is_empty());
    assert!(rig.change(json!({ "outcome": "done", "status": "review", "runEndedAt": "2026-12-10T05:00:00.000Z" })).is_empty());
    assert_eq!(rig.change(json!({ "outcome": "failed", "runEndedAt": "2026-12-10T06:00:00.000Z" })), vec!["failed"]);
    // Switched off while it shows: known already.
    assert!(rig.change(json!({ "tracking": null })).is_empty());
}

#[tokio::test]
async fn turning_tracking_on_closes_the_open_alert() {
    let rig = Rig::new("closes", quiet_ticket());
    let fired = rig.waits(json!({ "status": "review" }));
    assert_eq!(fired.len(), 1);
    for w in fired {
        rig.h.core.route(w).await;
    }
    assert!(rig.h.core.lock().waits.get("p/t1|review").is_some_and(|r| r.get("closedAt") == Some(&Value::Null)));
    rig.change(json!({ "tracking": { "on": true, "since": ON } }));
    assert!(rig.h.core.lock().waits.get("p/t1|review").is_some_and(|r| r.get("closedAt").is_some_and(|c| !c.is_null())));
}

#[test]
fn a_follow_up_coming_due_alerts_once_then_goes_quiet() {
    let rig = Rig::new("woke", quiet_ticket());
    rig.change(json!({ "tracking": { "on": true, "since": ON } }));
    assert!(rig.change(json!({ "status": "review" })).is_empty());
    // The follow-up wakes the ticket; its run ends in Review.
    assert_eq!(rig.change(json!({ "tracking": { "on": true, "since": ON, "wokeAt": "2026-12-10T03:05:00.000Z" }, "lastRunAt": "2026-12-10T03:06:00.000Z" })), vec!["review"]);
    assert!(rig.change(json!({ "lastRunAt": "2026-12-10T03:07:00.000Z" })).is_empty(), "once");
    // The user opens it: quiet again, tracking still on.
    assert!(rig.change(json!({ "tracking": { "on": true, "since": ON, "wokeAt": "2026-12-10T03:05:00.000Z", "seenAt": "2026-12-10T03:10:00.000Z" } })).is_empty());
    assert!(rig.change(json!({ "outcome": "failed" })).is_empty());
}

#[test]
fn a_missed_follow_up_breaks_through() {
    let rig = Rig::new("missed", quiet_ticket());
    rig.change(json!({ "tracking": { "on": true, "since": ON }, "status": "review" }));
    let fired = rig.change(json!({ "followUp": { "dueAt": "2026-12-09T00:00:00.000Z", "missedAt": "2026-12-10T03:00:00.000Z" } }));
    assert_eq!(fired, vec!["blocked"]);
}

#[test]
fn turning_tracking_off_shows_the_request_without_replaying_its_alert() {
    let rig = Rig::new("off", quiet_ticket());
    rig.change(json!({ "tracking": { "on": true, "since": ON } }));
    assert!(rig.change(json!({ "status": "review", "lastRunAt": "2026-12-10T03:00:00.000Z" })).is_empty());
    assert!(rig.change(json!({ "tracking": null })).is_empty(), "no sound or push for what came up while it was on");
    // Need me shows it: the ticket waits on the user again.
    let t = rig.board.tk();
    let list = rig.board.list("p");
    let a = ckanban_board_helper::index::attention::ticket_attention(&list, &t, None, false, None, &|_| false, &HashSet::new);
    assert_eq!(a.map(|a| a.label).as_deref(), Some("Ready for review"));
    // A new request after it is off alerts as usual.
    assert_eq!(rig.change(json!({ "outcome": "failed", "lastRunAt": "2026-12-10T05:00:00.000Z" })), vec!["failed"]);
}

#[tokio::test]
async fn notify_user_sends_nothing_for_a_tracked_ticket() {
    let rig = Rig::new("notify", json!({ "id": "t1", "title": "Kitchen quote", "status": "review", "tracking": { "on": true, "since": ON } }));
    let r = rig.h.watch.message("p", "t1", "Please call the installer", true, None).await.unwrap();
    assert_eq!(r["reason"], json!("tracking"));
    assert_eq!(r["delivered"], json!(false));
}
