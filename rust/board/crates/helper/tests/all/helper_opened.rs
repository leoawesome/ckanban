//! Opening a ticket settles the alerts sent about it before the open: the message's item state reads "seen", and no
//! later reminder step, "stopped reminding you" notice or summary line repeats that alert.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use ckanban_board_helper::bus::Bus;
use ckanban_board_helper::helper::board::{Facts, HelperBoard};
use ckanban_board_helper::helper::channels::Sender;
use ckanban_board_helper::helper::messages::Msg;
use ckanban_board_helper::helper::runner::SideFn;
use ckanban_board_helper::helper::waits::NewWait;
use ckanban_board_helper::helper::Helper;
use ckanban_board_helper::index::store::BoardList;
use ckanban_board_helper::index::ticket::Tk;
use ckanban_board_helper::runs::js;
use ckanban_board_helper::runs::side_call::SideCallResult;
use futures_util::future::BoxFuture;
use parking_lot::Mutex;
use serde_json::{Map, Value, json};

const BASE: &str = "http://localhost:4000";

struct FakeBoard {
    profiles: Vec<(String, String)>,
    lists: HashMap<String, Arc<BoardList>>,
}

impl HelperBoard for FakeBoard {
    fn ticket(&self, slug: &str, id: &str) -> Option<Arc<Tk>> {
        self.lists.get(slug).and_then(|l| l.get(id).cloned())
    }
    fn list(&self, slug: &str) -> Arc<BoardList> {
        self.lists.get(slug).cloned().unwrap_or_else(|| Arc::new(BoardList::new(slug, vec![], 0)))
    }
    fn profiles(&self) -> Vec<(String, String)> {
        self.profiles.clone()
    }
    fn has_profile(&self, slug: &str) -> bool {
        self.profiles.iter().any(|(s, _)| s == slug)
    }
    fn board_name(&self, slug: &str) -> String {
        self.profiles.iter().find(|(s, _)| s == slug).map(|(_, n)| n.clone()).unwrap_or_else(|| slug.to_string())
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
        BASE.into()
    }
}

struct FakeSender {
    results: Arc<Mutex<Map<String, Value>>>,
}

impl Sender for FakeSender {
    fn send(&self, _: Value, targets: Vec<String>) -> BoxFuture<'static, Result<Vec<Value>, String>> {
        let results = self.results.lock().clone();
        Box::pin(async move {
            Ok(targets
                .iter()
                .map(|c| {
                    let r = results.get(c).cloned().unwrap_or(json!({ "ok": true }));
                    let ok = r["ok"].as_bool().unwrap_or(false);
                    let mut m = Map::new();
                    m.insert("channel".into(), c.clone().into());
                    m.insert("ok".into(), ok.into());
                    let err = r.get("error").cloned().filter(|e| !e.is_null()).unwrap_or(if ok { Value::Null } else { Value::String(format!("{c} failed")) });
                    m.insert("error".into(), err);
                    if let Some(d) = r.get("devices") {
                        m.insert("devices".into(), d.clone());
                    }
                    Value::Object(m)
                })
                .collect())
        })
    }
    fn facts(&self) -> BoxFuture<'static, Facts> {
        Box::pin(async { Facts::default() })
    }
}

const KEY: &str = "p/t2|review";
const MIN: u64 = 60_000;

struct Rig {
    h: Arc<Helper>,
    clock: Arc<AtomicU64>,
    replies: Arc<Mutex<Vec<SideCallResult>>>,
    dir: std::path::PathBuf,
}

impl Drop for Rig {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

impl Rig {
    fn new(name: &str) -> Rig {
        let dir = std::env::temp_dir().join(format!("helper-opened-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let start = ckanban_core::time::parse_date("2026-11-29T03:36:00.000Z").unwrap();
        // "My night" is in this machine's time zone and the clock is a fixed UTC instant, so 03:36 UTC falls in the
        // default 22:00-07:00 night on a UTC machine (CI) and holds every alert for the morning. Put a one-hour night
        // twelve hours away from the start in local time: the tests (about four hours long) never reach it anywhere.
        let h = (ckanban_board_helper::helper::local::parts(start).hour + 12) % 24;
        let night = json!({ "night": { "start": format!("{h:02}:00"), "end": format!("{:02}:00", (h + 1) % 24) } });
        std::fs::write(dir.join("helper.json"), night.to_string()).unwrap();
        let clock = Arc::new(AtomicU64::new(start as u64));
        let c = clock.clone();
        let now: Arc<dyn Fn() -> f64 + Send + Sync> = Arc::new(move || c.load(Ordering::SeqCst) as f64);
        let tk = |id: &str, title: &str| Arc::new(Tk::from_json(json!({ "id": id, "title": title, "status": "review", "createdAt": "2026-11-28T10:00:00.000Z", "updatedAt": "2026-11-28T10:00:00.000Z" }).as_object().unwrap().clone(), false));
        let mut lists = HashMap::new();
        lists.insert("p".to_string(), Arc::new(BoardList::new("p", vec![tk("t2", "Kitchen quote"), tk("t3", "Other")], 0)));
        let board = Arc::new(FakeBoard { profiles: vec![("p".into(), "Product".into())], lists });
        let replies: Arc<Mutex<Vec<SideCallResult>>> = Arc::new(Mutex::new(Vec::new()));
        let r = replies.clone();
        let side: SideFn = Arc::new(move |_| {
            let next = {
                let mut q = r.lock();
                if q.is_empty() { SideCallResult::Err { error: "no reply".into(), cost_usd: None } } else { q.remove(0) }
            };
            Box::pin(async move { next })
        });
        let results = Arc::new(Mutex::new(json!({ "mac": { "ok": true }, "push": { "ok": true, "devices": 1 } }).as_object().unwrap().clone()));
        let h = Helper::with_clock(&dir, board, Arc::new(FakeSender { results }), side, Arc::new(Bus::new()), None, now);
        Rig { h, clock, replies, dir }
    }

    fn advance(&self, ms: u64) {
        self.clock.fetch_add(ms, Ordering::SeqCst);
    }

    fn reply(&self, decision: Value) {
        self.replies.lock().push(SideCallResult::Ok { text: js::stringify(&decision), cost_usd: 0.01, model: "claude-sonnet".into(), by: None });
    }

    fn messages(&self) -> Vec<Msg> {
        self.h.core.lock().messages.list_newest(true)
    }

    fn texts(&self) -> Vec<String> {
        self.messages().iter().map(|m| m.get("text").and_then(Value::as_str).unwrap_or("").to_string()).collect()
    }

    /// An urgent review wait on t2, alerted on push now, then reminders at +10 (a "telegram" step an AI might still name,
    /// never on since Telegram was removed, so it goes to the next channel) and push at +25 minutes.
    async fn urgent_alert(&self) -> Msg {
        let w = NewWait { board: "p".into(), ticket_id: "t2".into(), kind: "review".into(), identity: "review".into(), question: "Check the quote".into(), label: "Review".into(), since: "2026-11-29T03:30:00.000Z".into(), urgent: true, why: Some("client waits".into()) };
        self.h.core.route(w).await;
        self.reply(json!({ "sends": [{ "level": "urgent", "oneLine": "Kitchen quote needs your review", "why": "client waits", "itemKeys": [KEY], "escalation": [{ "channel": "push", "afterMin": 0 }, { "channel": "telegram", "afterMin": 10 }, { "channel": "push", "afterMin": 25 }] }], "nextWakeIn": 30, "notes": "", "log": "urgent" }));
        self.h.runner.tick().await;
        let alert = self.messages().into_iter().find(|m| m.get("level").and_then(Value::as_str) == Some("urgent")).expect("the urgent alert went out");
        alert
    }
}

fn state_of(h: &Helper, m: &Msg) -> Value {
    h.core.item_states(m).get(KEY).cloned().unwrap_or(Value::Null)
}

#[tokio::test]
async fn not_opened_keeps_reminding_and_reads_open() {
    let rig = Rig::new("control");
    let alert = rig.urgent_alert().await;
    assert_eq!(state_of(&rig.h, &alert), json!({ "state": "open" }));
    rig.advance(11 * MIN);
    rig.h.runner.tick().await;
    assert!(rig.texts().iter().any(|t| t.starts_with("Reminder 1 of 2, not opened yet.")), "the harness sends the first reminder: {:?}", rig.texts());
}

#[tokio::test]
async fn opened_after_the_alert_reads_seen_and_stops_every_later_message() {
    let rig = Rig::new("opened");
    let alert = rig.urgent_alert().await;
    rig.advance(10 * MIN + 1000);
    rig.h.runner.tick().await;
    let reminder = rig.messages().into_iter().find(|m| m.get("level").and_then(Value::as_str) == Some("reminder")).expect("first reminder");
    rig.advance(6 * MIN);
    rig.h.core.opened("p", "t2");
    let opened_at = rig.h.core.lock().waits.get(KEY).and_then(|r| r.get("openedAt").cloned()).unwrap();
    // The wait itself stays open (the review is still to do), yet both messages sent before the open are settled.
    assert!(rig.h.core.lock().waits.get(KEY).is_some_and(|r| r.get("closedAt") == Some(&Value::Null)));
    let seen = json!({ "state": "answered", "at": opened_at, "how": "seen", "openedAt": opened_at });
    assert_eq!(state_of(&rig.h, &alert), seen);
    assert_eq!(state_of(&rig.h, &reminder), seen);
    // The Messages screen: once read, neither message stays under "Needs you" for this wait.
    for m in [&alert, &reminder] {
        rig.h.core.lock().messages.mark_read(m.get("id").and_then(Value::as_str).unwrap());
    }
    let needs = rig.h.core.needs_you(&rig.messages());
    assert!(!needs.contains(alert["id"].as_str().unwrap()) && !needs.contains(reminder["id"].as_str().unwrap()), "{needs:?}");
    let before = rig.messages().len();
    // Past the last step and past the hard expiry: no reminder, no "I've stopped reminding you".
    for _ in 0..6 {
        rig.advance(30 * MIN);
        rig.h.runner.tick().await;
    }
    let after = rig.texts();
    assert!(!after.iter().any(|t| t.starts_with("Reminder 2 of")), "{after:?}");
    assert!(!after.iter().any(|t| t.contains("stopped reminding you")), "{after:?}");
    // Newest first: whatever went out after the open (a wake's summary, say) doesn't name the opened wait.
    let all = rig.messages();
    let new = &all[..all.len() - before];
    assert!(new.iter().all(|m| !serde_json::to_string(m).unwrap().contains(KEY)), "{new:?}");
}

#[tokio::test]
async fn a_message_after_the_open_still_reads_open() {
    let rig = Rig::new("later");
    rig.urgent_alert().await;
    rig.advance(2 * MIN);
    rig.h.core.opened("p", "t2");
    rig.advance(MIN);
    let mut m = ckanban_board_helper::helper::messages::NewMessage::new("routine", "Still waiting", "Kitchen quote");
    m.items = vec![json!({ "key": KEY, "board": "p", "ticketId": "t2", "title": "Kitchen quote" })];
    let later = rig.h.core.add_message(m);
    assert_eq!(state_of(&rig.h, &later), json!({ "state": "open" }));
}

#[tokio::test]
async fn a_later_summary_leaves_the_opened_wait_out_of_still_waiting() {
    let rig = Rig::new("summary");
    let w = |id: &str| NewWait { board: "p".into(), ticket_id: id.into(), kind: "review".into(), identity: "review".into(), question: "Check it".into(), label: "Review".into(), since: "2026-11-29T03:30:00.000Z".into(), urgent: false, why: None };
    rig.h.core.route(w("t2")).await;
    rig.reply(json!({ "sends": [{ "level": "summary", "oneLine": "Kitchen quote waits on you", "why": "", "itemKeys": [KEY], "escalation": [] }], "nextWakeIn": 30, "notes": "", "log": "" }));
    rig.h.runner.wake().await;
    let rec = rig.h.core.lock().waits.get(KEY).cloned();
    let texts = rig.texts();
    assert!(rec.as_ref().is_some_and(|r| r.get("toldAt").is_some_and(|t| !t.is_null())), "the first summary told t2: {rec:?} {texts:?}");
    rig.advance(5 * MIN);
    rig.h.core.opened("p", "t2");
    rig.advance(MIN);
    rig.h.core.route(w("t3")).await;
    rig.reply(json!({ "sends": [{ "level": "summary", "oneLine": "Other waits on you", "why": "", "itemKeys": ["p/t3|review"], "escalation": [] }], "nextWakeIn": 30, "notes": "", "log": "" }));
    // Past the 3-hour gap between summaries, so this one goes out.
    rig.advance(181 * MIN);
    rig.h.runner.wake().await;
    let newest = rig.messages().into_iter().next().unwrap();
    let text = serde_json::to_string(&newest).unwrap();
    assert!(text.contains("p/t3|review"), "the second summary went out: {text}");
    assert!(!text.contains(KEY), "it doesn't list the opened t2 as still waiting: {text}");
}

/// The real case (4 Dec 2026): a "Claude replied" wait from 14:51, the user opens the ticket at 15:27, the reply
/// wait closes, and a "Ready for review" wait arrives with the same older `since`. It starts opened and never alerts.
async fn replay_reply_then_review(rig: &Rig, review_since: &str) {
    let since = "2026-11-29T03:00:00.000Z";
    let reply = NewWait { board: "p".into(), ticket_id: "t2".into(), kind: "reply".into(), identity: "reply".into(), question: "Claude replied".into(), label: "Read the reply".into(), since: since.into(), urgent: false, why: None };
    rig.h.core.route(reply).await;
    rig.advance(30 * MIN);
    rig.h.core.opened("p", "t2");
    rig.advance(MIN / 10);
    rig.h.core.settled("p", "t2", None, &[]);
    let review = NewWait { board: "p".into(), ticket_id: "t2".into(), kind: "review".into(), identity: "review".into(), question: "Check the quote".into(), label: "Review".into(), since: review_since.into(), urgent: true, why: Some("[URGENT] in the title".into()) };
    rig.h.core.route(review).await;
}

#[tokio::test]
async fn a_review_wait_queued_after_the_open_with_an_older_since_never_alerts() {
    let rig = Rig::new("replay");
    replay_reply_then_review(&rig, "2026-11-29T03:00:00.000Z").await;
    let rec = rig.h.core.lock().waits.get(KEY).cloned().unwrap();
    let opened = rig.h.core.lock().waits.get("p/t2|reply").and_then(|r| r.get("openedAt").cloned()).unwrap();
    assert_eq!(rec.get("openedAt"), Some(&opened), "{rec:?}");
    assert_eq!(rec.get("toldVia"), Some(&json!("opened")));
    assert_eq!(rec.get("fallbackAt"), Some(&Value::Null));
    assert_eq!(rec.get("digestAt"), Some(&Value::Null));
    assert_eq!(rec.get("closedAt"), Some(&Value::Null), "the review itself is still to do");
    // Even a wake that wants to alert it can't: the checks refuse an opened wait.
    rig.reply(json!({ "sends": [{ "level": "urgent", "oneLine": "Kitchen quote needs your review", "why": "client waits", "itemKeys": [KEY], "escalation": [{ "channel": "push", "afterMin": 0 }, { "channel": "telegram", "afterMin": 10 }] }], "nextWakeIn": 30, "notes": "", "log": "urgent" }));
    for _ in 0..8 {
        rig.h.runner.tick().await;
        rig.advance(15 * MIN);
    }
    let texts = rig.texts();
    assert!(rig.messages().iter().all(|m| m.get("level").and_then(Value::as_str) != Some("urgent")), "{texts:?}");
    assert!(!texts.iter().any(|t| t.starts_with("Reminder")), "{texts:?}");
    let rec = rig.h.core.lock().waits.get(KEY).cloned().unwrap();
    assert!(rec.get("reminders").and_then(Value::as_array).is_some_and(|a| a.is_empty()), "{rec:?}");
}

#[tokio::test]
async fn a_review_wait_from_after_the_last_open_still_alerts() {
    let rig = Rig::new("after-open");
    // The open was at 04:06:00; this review is from 3 seconds later.
    replay_reply_then_review(&rig, "2026-11-29T04:06:03.000Z").await;
    let rec = rig.h.core.lock().waits.get(KEY).cloned().unwrap();
    assert!(rec.get("openedAt").is_none_or(|v| v.is_null()), "{rec:?}");
    assert_eq!(rec.get("toldAt"), Some(&Value::Null));
    rig.reply(json!({ "sends": [{ "level": "urgent", "oneLine": "Kitchen quote needs your review", "why": "client waits", "itemKeys": [KEY], "escalation": [{ "channel": "push", "afterMin": 0 }, { "channel": "telegram", "afterMin": 10 }] }], "nextWakeIn": 30, "notes": "", "log": "urgent" }));
    rig.h.runner.tick().await;
    assert!(rig.messages().iter().any(|m| m.get("level").and_then(Value::as_str) == Some("urgent")), "{:?}", rig.texts());
}
