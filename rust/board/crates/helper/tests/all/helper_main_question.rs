//! A main ticket's question while its tasks work: one wait and one alert, also when a finished task wakes the main
//! ticket or its run asks the same thing again; the answer ends it.

use std::collections::HashSet;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use ckanban_board_helper::bus::{Bus, BusEvent};
use ckanban_board_helper::helper::Helper;
use ckanban_board_helper::helper::board::{Facts, HelperBoard};
use ckanban_board_helper::helper::channels::Sender;
use ckanban_board_helper::helper::runner::SideFn;
use ckanban_board_helper::index::store::BoardList;
use ckanban_board_helper::index::ticket::Tk;
use ckanban_board_helper::runs::side_call::SideCallResult;
use futures_util::future::BoxFuture;
use parking_lot::Mutex;
use serde_json::{Value, json};

/// A board whose one ticket, its chat and its run the test sets.
pub(super) struct Board {
    pub(super) ticket: Mutex<Value>,
    /// A step of it (`t2`) with the same chat, when the test has one.
    step: Mutex<Option<Value>>,
    session: Mutex<Value>,
    running: AtomicBool,
}

impl Board {
    fn tk(&self) -> Arc<Tk> {
        Arc::new(Tk::from_json(self.ticket.lock().as_object().unwrap().clone(), false))
    }
    fn step(&self) -> Option<Arc<Tk>> {
        self.step.lock().as_ref().map(|s| Arc::new(Tk::from_json(s.as_object().unwrap().clone(), false)))
    }
}

impl HelperBoard for Board {
    fn ticket(&self, _: &str, id: &str) -> Option<Arc<Tk>> {
        if id == "t2" { self.step() } else { (id == "t1").then(|| self.tk()) }
    }
    fn list(&self, slug: &str) -> Arc<BoardList> {
        Arc::new(BoardList::new(slug, std::iter::once(self.tk()).chain(self.step()).collect(), 0))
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
        Some(self.session.lock().clone())
    }
    fn running(&self, _: &str, _: &str) -> bool {
        self.running.load(Ordering::SeqCst)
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
    fn set_snooze(&self, _: &str, id: &str, snooze: Option<Value>) {
        assert_eq!(id, "t1");
        self.ticket.lock()["snooze"] = snooze.unwrap_or(Value::Null);
    }
    fn base_url(&self) -> String {
        "http://localhost:4000".into()
    }
}

struct Log(Arc<Mutex<Vec<Value>>>);
impl Sender for Log {
    fn send(&self, out: Value, targets: Vec<String>) -> BoxFuture<'static, Result<Vec<Value>, String>> {
        self.0.lock().push(out);
        Box::pin(async move { Ok(targets.iter().map(|c| json!({ "channel": c, "ok": true, "error": null })).collect()) })
    }
    fn facts(&self) -> BoxFuture<'static, Facts> {
        Box::pin(async { Facts::default() })
    }
}

pub(super) struct Rig {
    pub(super) h: Arc<Helper>,
    pub(super) board: Arc<Board>,
    pub(super) clock: Arc<AtomicU64>,
    /// What went out: its level and its text.
    pub(super) sent: Arc<Mutex<Vec<Value>>>,
    dir: std::path::PathBuf,
}

impl Drop for Rig {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

impl Rig {
    pub(super) fn new(name: &str, ticket: Value) -> Rig {
        let dir = std::env::temp_dir().join(format!("helper-main-question-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let start = ckanban_core::time::parse_date("2026-12-10T03:00:00.000Z").unwrap();
        let clock = Arc::new(AtomicU64::new(start as u64));
        let c = clock.clone();
        let now: Arc<dyn Fn() -> f64 + Send + Sync> = Arc::new(move || c.load(Ordering::SeqCst) as f64);
        let board = Arc::new(Board { ticket: Mutex::new(ticket), step: Mutex::new(None), session: Mutex::new(json!({})), running: AtomicBool::new(false) });
        let sent = Arc::new(Mutex::new(Vec::new()));
        let side: SideFn = Arc::new(|_| Box::pin(async { SideCallResult::Err { error: "no reply".into(), cost_usd: None } }));
        let h = Helper::with_clock(&dir, board.clone(), Arc::new(Log(sent.clone())), side, Arc::new(Bus::new()), None, now);
        h.watch.stock_take();
        Rig { h, board, clock, sent, dir }
    }

    /// The ticket, its chat and its run as given; the watcher looks until that has settled and what it finds is sent.
    /// The labels of what it sent.
    pub(super) async fn now(&self, running: bool, ticket: Value, session: Value) -> Vec<String> {
        self.board.running.store(running, Ordering::SeqCst);
        *self.board.session.lock() = session;
        let t = {
            let mut t = self.board.ticket.lock();
            for (k, v) in ticket.as_object().unwrap() {
                t[k] = v.clone();
            }
            t.clone()
        };
        self.h.watch.on_event(&Arc::new(BusEvent::new(json!({ "type": "ticket.updated", "profile": "p", "ticket": t }))));
        let mut fired = self.h.watch.look();
        self.clock.fetch_add(6_000, Ordering::SeqCst);
        fired.extend(self.h.watch.look());
        let labels = fired.iter().map(|w| w.label.clone()).collect();
        for w in fired {
            self.h.core.route(w).await;
        }
        labels
    }

    /// The step as given, then as `now`.
    async fn step(&self, step: Value, session: Value) -> Vec<String> {
        *self.board.step.lock() = Some(step.clone());
        self.h.watch.on_event(&Arc::new(BusEvent::new(json!({ "type": "ticket.updated", "profile": "p", "ticket": step }))));
        self.now(false, json!({}), session).await
    }

    /// Every wait of the ticket ever recorded, and how many are open.
    fn records(&self) -> (usize, usize) {
        let st = self.h.core.lock();
        (st.waits.all().count(), st.waits.open().len())
    }
}

fn main_ticket(plan: Value) -> Value {
    json!({ "id": "t1", "title": "Shop", "status": "review", "main": true, "sessionId": "s1", "outcome": "done", "plan": plan, "createdAt": "2026-11-28T10:00:00.000Z", "updatedAt": "2026-11-28T10:00:00.000Z" })
}
/// The chat with this form open since `at`; `form` is the form's own id (asked again: a new one).
pub(super) fn asks(form: &str, question: &str, at: &str) -> Value {
    json!({ "openQuestions": 1, "openFormId": form, "openForm": [{ "question": question }], "lastMessage": { "role": "assistant", "text": "One thing.", "at": at } })
}
const Q: &str = "Which colour?";

#[tokio::test]
async fn a_question_while_tasks_work_alerts_once_through_every_wake_and_ends_with_the_answer() {
    let rig = Rig::new("wakes", main_ticket(json!({ "state": "running" })));
    let first = asks("f1", Q, "2026-12-10T03:00:00.000Z");
    assert_eq!(rig.now(false, json!({}), first.clone()).await, vec!["Answer 1 question"]);
    assert_eq!(rig.records(), (1, 1));
    // A finished task wakes the main ticket; the run leaves the form alone, the next one asks it again.
    let wake = json!({ "status": "in_progress", "outcome": null });
    let rest = json!({ "status": "review", "outcome": "done" });
    assert!(rig.now(true, wake.clone(), first).await.is_empty());
    assert_eq!(rig.records(), (1, 1), "the question still waits while the main ticket works");
    let again = asks("f2", Q, "2026-12-10T03:05:00.000Z");
    assert!(rig.now(false, rest.clone(), again.clone()).await.is_empty());
    assert!(rig.now(true, wake.clone(), again.clone()).await.is_empty());
    // The board starts anew in the middle of that run.
    rig.h.watch.stock_take();
    assert!(rig.now(false, rest.clone(), again).await.is_empty());
    assert_eq!(rig.records(), (1, 1));
    // Another question is another alert.
    assert_eq!(rig.now(false, rest.clone(), asks("f3", "Which size?", "2026-12-10T03:10:00.000Z")).await, vec!["Answer 1 question"]);
    assert_eq!(rig.records(), (2, 1));
    // The answer ends the wait at once, while the run it starts works.
    assert!(rig.now(true, wake, json!({ "openQuestions": 0, "openForm": [] })).await.is_empty());
    assert_eq!(rig.records(), (2, 0));
}

#[tokio::test]
async fn a_run_that_asks_for_the_first_time_alerts_only_when_it_ends() {
    let rig = Rig::new("first", main_ticket(json!({ "state": "running" })));
    let ask = asks("f1", Q, "2026-12-10T03:00:00.000Z");
    assert!(rig.now(true, json!({ "status": "in_progress" }), ask.clone()).await.is_empty());
    assert_eq!(rig.records(), (0, 0));
    assert_eq!(rig.now(false, json!({ "status": "review" }), ask).await, vec!["Answer 1 question"]);
}

#[tokio::test]
async fn a_plan_stopped_by_a_question_is_one_wait_known_by_its_question() {
    for (name, status) in [("stuck", "review"), ("stuck-backlog", "backlog")] {
        let rig = Rig::new(name, main_ticket(json!({ "state": "running" })));
        let ask = asks("f1", Q, "2026-12-10T03:00:00.000Z");
        let stuck = json!({ "status": status, "outcome": "needs_input", "plan": { "state": "stuck", "reason": "there are questions for you" } });
        // The form opens a moment before the plan stops on it.
        let mut sent = rig.now(false, json!({ "status": status }), ask.clone()).await;
        sent.extend(rig.now(false, stuck.clone(), ask.clone()).await);
        assert_eq!(sent, vec!["Answer 1 question"], "{name}");
        // A follow-up's run doesn't answer it.
        assert!(rig.now(true, json!({ "status": "in_progress", "outcome": null }), ask.clone()).await.is_empty(), "{name}");
        assert!(rig.now(false, stuck, ask).await.is_empty(), "{name}");
        assert_eq!(rig.records(), (1, 1), "{name}");
        let key = rig.h.core.lock().waits.open()[0]["question"].clone();
        assert_eq!(key, json!(Q), "{name}");
    }
}

#[tokio::test]
async fn a_question_in_words_that_stopped_the_plan_is_one_wait_too() {
    let rig = Rig::new("words", main_ticket(json!({ "state": "running" })));
    let said = json!({ "openQuestions": 0, "lastMessage": { "role": "assistant", "text": "Left or right?", "at": "2026-12-10T03:00:00.000Z" } });
    let stuck = json!({ "status": "review", "outcome": "needs_input", "plan": { "state": "stuck", "reason": "there are questions for you" } });
    assert_eq!(rig.now(false, stuck.clone(), said.clone()).await, vec!["Needs your answer"]);
    assert!(rig.now(true, json!({ "status": "in_progress", "outcome": null }), said.clone()).await.is_empty());
    assert!(rig.now(false, stuck, said.clone()).await.is_empty());
    assert_eq!(rig.records(), (1, 1));
    assert!(rig.now(true, json!({ "status": "in_progress", "outcome": null, "plan": { "state": "running" } }), said).await.is_empty());
    assert_eq!(rig.records(), (1, 0));
}

/// Skip and "Answer after all" on the ticket's own form.
#[tokio::test]
async fn a_skipped_question_that_comes_back_sends_no_second_alert() {
    // `restart`: the board starts anew between the two.
    for (name, restart) in [("back", false), ("back-restart", true)] {
        let rig = Rig::new(name, json!({ "id": "t1", "title": "Shop", "status": "review", "sessionId": "s1", "outcome": "needs_input", "runEndedAt": "2026-12-10T03:00:00.000Z", "createdAt": "2026-11-28T10:00:00.000Z", "updatedAt": "2026-11-28T10:00:00.000Z" }));
        let ask = asks("f1", Q, "2026-12-10T03:00:00.000Z");
        assert_eq!(rig.now(false, json!({}), ask.clone()).await, vec!["Answer 1 question"], "{name}");
        let skip = json!({ "closedForms": { "f1": { "at": "2026-12-10T03:01:00.000Z", "by": "user", "run": "2026-12-10T03:00:00.000Z", "sessionId": "s1" } } });
        rig.now(false, skip.clone(), ask.clone()).await;
        if restart {
            rig.h.watch.stock_take();
        }
        assert!(rig.now(false, json!({ "closedForms": {} }), ask.clone()).await.is_empty(), "{name}: it came back by the user's own press");
        // Later looks stay quiet too, and the next question alerts as ever, also the same words asked anew.
        assert!(rig.now(false, json!({ "title": "Shop 2" }), ask.clone()).await.is_empty(), "{name}");
        rig.now(false, skip, ask).await;
        let next = json!({ "closedForms": { "f1": { "at": "2026-12-10T03:01:00.000Z", "by": "user", "run": "2026-12-10T03:00:00.000Z", "sessionId": "s1" } }, "runEndedAt": "2026-12-10T04:00:00.000Z" });
        assert_eq!(rig.now(false, next, asks("f2", Q, "2026-12-10T04:00:00.000Z")).await, vec!["Answer 1 question"], "{name}");
    }
}

/// The same for a step that talks to the user: its question is a wait of the main ticket.
#[tokio::test]
async fn a_steps_skipped_question_that_comes_back_sends_no_second_alert() {
    let main = json!({ "id": "t1", "title": "Shop", "status": "review", "main": true, "outcome": "done", "plan": { "state": "running" }, "createdAt": "2026-11-28T10:00:00.000Z", "updatedAt": "2026-11-28T10:00:00.000Z" });
    let rig = Rig::new("step", main);
    let step = |closed: Value, ended: &str| {
        json!({ "id": "t2", "title": "Colours", "status": "review", "tool": true, "kind": "with_you", "parentId": "t1", "sessionId": "s1", "outcome": "needs_input", "runEndedAt": ended, "closedForms": closed, "createdAt": "2026-11-28T10:00:00.000Z", "updatedAt": "2026-11-28T10:00:00.000Z" })
    };
    let (first, second) = ("2026-12-10T03:00:00.000Z", "2026-12-10T04:00:00.000Z");
    let ask = asks("f1", Q, first);
    assert!(!rig.step(step(json!({}), first), ask.clone()).await.is_empty());
    let skipped = json!({ "f1": { "at": "2026-12-10T03:01:00.000Z", "by": "user", "run": first, "sessionId": "s1" } });
    assert!(rig.step(step(skipped.clone(), first), ask.clone()).await.is_empty());
    assert!(rig.step(step(json!({}), first), ask.clone()).await.is_empty());
    assert!(rig.step(step(skipped.clone(), first), ask).await.is_empty());
    assert!(!rig.step(step(skipped, second), asks("f2", Q, second)).await.is_empty(), "asked anew: an alert again");
}

/// On a main ticket whose tasks go on, the returned question also stays quiet through the short runs they wake it for.
#[tokio::test]
async fn a_returned_question_stays_quiet_when_a_task_wakes_its_main_ticket() {
    let mut main = main_ticket(json!({ "state": "running" }));
    main["runEndedAt"] = json!("2026-12-10T03:00:00.000Z");
    let rig = Rig::new("back-wake", main);
    let ask = asks("f1", Q, "2026-12-10T03:00:00.000Z");
    assert_eq!(rig.now(false, json!({}), ask.clone()).await, vec!["Answer 1 question"]);
    let skip = json!({ "closedForms": { "f1": { "at": "2026-12-10T03:01:00.000Z", "by": "user", "run": "2026-12-10T03:00:00.000Z", "sessionId": "s1" } } });
    assert!(rig.now(false, skip, ask.clone()).await.is_empty());
    assert!(rig.now(false, json!({ "closedForms": {} }), ask.clone()).await.is_empty());
    assert!(rig.now(true, json!({ "status": "in_progress", "outcome": null }), ask.clone()).await.is_empty());
    assert!(rig.now(false, json!({ "status": "review", "outcome": "done" }), ask).await.is_empty(), "the same question again");
}
