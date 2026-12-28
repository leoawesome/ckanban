//! A snoozed ticket is quiet until its time, whatever it asks meanwhile; a new question marked urgent, or an urgent
//! message of its AI, ends the snooze and is told as always.

use std::sync::atomic::Ordering;

use serde_json::{Value, json};

use super::helper_main_question::{Rig, asks};

const MIN: u64 = 60_000;
/// An hour after the rig's start.
const UNTIL: &str = "2026-12-10T04:00:00.000Z";

fn ticket(snooze: Value) -> Value {
    json!({ "id": "t1", "title": "Shop", "status": "review", "sessionId": "s1", "outcome": "needs_input", "createdAt": "2026-11-28T10:00:00.000Z", "updatedAt": "2026-11-28T10:00:00.000Z", "snooze": snooze })
}
fn urgent(form: &str, question: &str) -> Value {
    let mut s = asks(form, question, "2026-12-10T03:00:00.000Z");
    s["openAsk"] = json!({ "urgent": true, "why": "Customers are billed twice." });
    s
}

impl Rig {
    async fn minutes(&self, n: u64) {
        for _ in 0..n {
            self.clock.fetch_add(MIN, Ordering::SeqCst);
            self.h.runner.tick().await;
            self.h.core.tick().await;
        }
    }
    fn snooze(&self) -> Value {
        self.board.ticket.lock()["snooze"].clone()
    }
    /// What went out about the ticket: not the helper's own hello and pause.
    fn told(&self) -> usize {
        self.sent.lock().iter().filter(|m| m["title"] == json!("Shop")).count()
    }
}

#[tokio::test]
async fn a_normal_question_stays_quiet_until_the_snooze_ends_and_is_told_then() {
    let z = json!({ "until": UNTIL, "urgent": [] });
    let rig = Rig::new("snooze-quiet", ticket(z.clone()));
    rig.now(false, json!({}), asks("f1", "Which colour?", "2026-12-10T03:00:00.000Z")).await;
    rig.now(false, json!({}), asks("f2", "Which size?", "2026-12-10T03:05:00.000Z")).await;
    rig.minutes(45).await;
    assert_eq!((rig.told(), rig.snooze()), (0, z), "{:?}", rig.sent.lock());
    rig.minutes(30).await;
    assert_eq!(rig.told(), 1, "{:?}", rig.sent.lock());
}

#[tokio::test]
async fn a_new_urgent_question_ends_the_snooze_and_is_told() {
    let rig = Rig::new("snooze-urgent", ticket(json!({ "until": "9999-12-31T23:59:59.000Z", "urgent": [] })));
    rig.now(false, json!({}), urgent("f1", "Stop the billing?")).await;
    assert_eq!(rig.snooze(), Value::Null);
    rig.minutes(10).await;
    assert!(rig.told() > 0);
}

#[tokio::test]
async fn an_urgent_question_that_was_open_at_the_snooze_keeps_it_and_the_next_one_ends_it() {
    let rig = Rig::new("snooze-known", ticket(Value::Null));
    rig.now(false, json!({}), urgent("f1", "Stop the billing?")).await;
    let known = rig.h.watch.urgent_now("p", "t1");
    assert_eq!(known.len(), 1);
    rig.board.ticket.lock()["snooze"] = json!({ "until": UNTIL, "urgent": known });
    rig.now(false, json!({}), urgent("f1", "Stop the billing?")).await;
    rig.h.watch.stock_take();
    assert_eq!(rig.snooze()["until"], json!(UNTIL));
    rig.now(false, json!({}), urgent("f2", "Refund them now?")).await;
    assert_eq!(rig.snooze(), Value::Null);
}

#[tokio::test]
async fn a_snooze_of_an_older_version_that_holds_goes_on_and_one_that_was_over_stays_over() {
    let session = asks("f1", "Which colour?", "2026-12-10T03:00:00.000Z");
    let rig = Rig::new("snooze-old", ticket(Value::Null));
    rig.now(false, json!({}), session).await;
    let key = "questions|Answer 1 question|2026-12-10T03:00:00.000Z||needs_input|";
    rig.board.ticket.lock()["snooze"] = json!({ "until": UNTIL, "key": key });
    rig.h.watch.stock_take();
    assert_eq!(rig.snooze(), json!({ "until": UNTIL, "urgent": [] }));
    let over = json!({ "until": UNTIL, "key": "review|Ready for review||||" });
    rig.board.ticket.lock()["snooze"] = over.clone();
    rig.h.watch.stock_take();
    assert_eq!((rig.snooze(), rig.h.core.snoozed_until("p", "t1")), (over, None));
}

#[tokio::test]
async fn a_message_of_the_ai_waits_for_the_end_of_the_snooze_and_an_urgent_one_ends_it() {
    let rig = Rig::new("snooze-message", ticket(json!({ "until": UNTIL, "urgent": [] })));
    let r = rig.h.watch.message("p", "t1", "The numbers are in", false, None).await.unwrap();
    assert_eq!((&r["delivered"], &r["reason"], &r["heldUntil"]), (&json!(false), &json!("snoozed"), &json!(UNTIL)), "{r}");
    rig.minutes(30).await;
    assert_eq!(rig.told(), 0, "{:?}", rig.sent.lock());
    rig.h.watch.message("p", "t1", "The shop is down", true, Some("Nobody can order.")).await.unwrap();
    assert_eq!((rig.snooze(), rig.told() > 0), (Value::Null, true));
}
