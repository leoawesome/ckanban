//! An urgent notify_user goes out at once, sent by the board itself (helper on or off), on every device (also one
//! with the board on screen), with no 10-minute gap; the helper counts it as alerted and never sends it again; the
//! board's own "seen" ping right after the send doesn't close it, a real open later does (no reminders then); at night it waits for the morning unless the user allowed night alerts. A non-urgent message keeps
//! the gap, which starts only when a message went out or was handed to the helper.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use ckanban_board_helper::bus::Bus;
use ckanban_board_helper::helper::board::{Facts, HelperBoard};
use ckanban_board_helper::helper::channels::Sender;
use ckanban_board_helper::helper::runner::SideFn;
use ckanban_board_helper::helper::waits::{NewWait, rs};
use ckanban_board_helper::helper::{Helper, notify_settings};
use ckanban_board_helper::index::store::BoardList;
use ckanban_board_helper::index::ticket::Tk;
use ckanban_board_helper::runs::js;
use ckanban_board_helper::runs::side_call::SideCallResult;
use futures_util::future::BoxFuture;
use parking_lot::Mutex;
use serde_json::{Map, Value, json};

pub(super) const MIN: u64 = 60_000;

struct FakeBoard {
    lists: HashMap<String, Arc<BoardList>>,
    comments: Mutex<Vec<(String, String)>>,
}

impl HelperBoard for FakeBoard {
    fn ticket(&self, slug: &str, id: &str) -> Option<Arc<Tk>> {
        self.lists.get(slug).and_then(|l| l.get(id).cloned())
    }
    fn list(&self, slug: &str) -> Arc<BoardList> {
        self.lists.get(slug).cloned().unwrap_or_else(|| Arc::new(BoardList::new(slug, vec![], 0)))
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
    fn add_comment(&self, _: &str, id: &str, text: &str) {
        self.comments.lock().push((id.to_string(), text.to_string()));
    }
    fn base_url(&self) -> String {
        "http://localhost:4000".into()
    }
}

/// A ticket with two messages waiting for the user's Send.
fn send_ticket() -> Arc<Tk> {
    let card = |id: &str, to: &str, text: &str| json!({ "id": id, "to": to, "where": "WhatsApp", "text": text, "files": ["/x/cabinet-plan.pdf"], "state": "waiting", "version": 2, "at": "2026-11-28T10:00:00.000Z" });
    let t = json!({ "id": "t3", "title": "Cabinet", "status": "review", "outcome": "needs_input", "createdAt": "2026-11-28T10:00:00.000Z", "updatedAt": "2026-11-28T10:00:00.000Z",
        "sendCards": [card("m_1", "Mei Ling", "The 12th works."), card("m_2", "Ah Seng", &"long ".repeat(100))] });
    Arc::new(Tk::from_json(t.as_object().unwrap().clone(), false))
}

#[derive(Clone, Debug)]
pub(super) struct Sent {
    pub(super) out: Value,
    targets: Vec<String>,
}

/// Every channel answers with its entry in `results` (default ok), the way the real channels do.
struct FakeSender {
    results: Arc<Mutex<Map<String, Value>>>,
    log: Arc<Mutex<Vec<Sent>>>,
}

impl Sender for FakeSender {
    fn send(&self, out: Value, targets: Vec<String>) -> BoxFuture<'static, Result<Vec<Value>, String>> {
        let results = self.results.lock().clone();
        self.log.lock().push(Sent { out, targets: targets.clone() });
        Box::pin(async move {
            Ok(targets
                .iter()
                .map(|c| {
                    let mut r = results.get(c).cloned().unwrap_or(json!({ "ok": true }));
                    r["channel"] = c.clone().into();
                    if r.get("error").is_none() {
                        r["error"] = if r["ok"] == json!(true) { Value::Null } else { format!("{c} failed").into() };
                    }
                    r
                })
                .collect())
        })
    }
    fn facts(&self) -> BoxFuture<'static, Facts> {
        Box::pin(async { Facts::default() })
    }
}

pub(super) struct Rig {
    pub(super) h: Arc<Helper>,
    bus: Arc<Bus>,
    clock: Arc<AtomicU64>,
    pub(super) replies: Arc<Mutex<Vec<SideCallResult>>>,
    pub(super) log: Arc<Mutex<Vec<Sent>>>,
    results: Arc<Mutex<Map<String, Value>>>,
    board: Arc<FakeBoard>,
    pub(super) dir: std::path::PathBuf,
}

impl Drop for Rig {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

pub(super) const START: &str = "2026-11-29T03:36:00.000Z";

impl Rig {
    /// helper: the helper setting; night: Some(opt_in) puts the start inside a one-hour night (else it is 12 hours
    /// away).
    pub(super) fn new(name: &str, helper: bool, night: Option<Option<bool>>) -> Rig {
        let dir = std::env::temp_dir().join(format!("helper-urgent-msg-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let start = ckanban_core::time::parse_date(START).unwrap();
        let hour = ckanban_board_helper::helper::local::parts(start).hour;
        let h = if night.is_some() { hour } else { (hour + 12) % 24 };
        let mut hj = json!({ "night": { "start": format!("{h:02}:00"), "end": format!("{:02}:00", (h + 1) % 24) } });
        if let Some(Some(opt)) = night {
            hj["nightOptIn"] = opt.into();
        }
        std::fs::write(dir.join("helper.json"), hj.to_string()).unwrap();
        let settings = json!({ "mac": true, "push": true, "helper": helper });
        notify_settings::write_notify(&dir, &notify_settings::normalize_from_file(&settings).unwrap()).unwrap();
        let clock = Arc::new(AtomicU64::new(start as u64));
        let c = clock.clone();
        let now: Arc<dyn Fn() -> f64 + Send + Sync> = Arc::new(move || c.load(Ordering::SeqCst) as f64);
        let tk = |id: &str, title: &str| Arc::new(Tk::from_json(json!({ "id": id, "title": title, "status": "in_progress", "createdAt": "2026-11-28T10:00:00.000Z", "updatedAt": "2026-11-28T10:00:00.000Z" }).as_object().unwrap().clone(), false));
        let mut lists = HashMap::new();
        lists.insert("p".to_string(), Arc::new(BoardList::new("p", vec![tk("t2", "Kitchen quote"), send_ticket()], 0)));
        let board = Arc::new(FakeBoard { lists, comments: Mutex::new(Vec::new()) });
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
        let log = Arc::new(Mutex::new(Vec::new()));
        let bus = Arc::new(Bus::new());
        let h = Helper::with_clock(&dir, board.clone(), Arc::new(FakeSender { results: results.clone(), log: log.clone() }), side, bus.clone(), None, now);
        Rig { h, bus, clock, replies, log, results, board, dir }
    }

    pub(super) fn advance(&self, ms: u64) {
        self.clock.fetch_add(ms, Ordering::SeqCst);
    }

    pub(super) async fn tick(&self) {
        self.h.runner.tick().await;
        self.h.core.tick().await;
    }

    pub(super) async fn say(&self, text: &str, urgent: bool) -> Result<Value, (u16, String)> {
        self.h.watch.message("p", "t2", text, urgent, Some("the client waits")).await
    }

    fn sends(&self, level: &str) -> Vec<Sent> {
        self.log.lock().iter().filter(|s| s.out["level"] == json!(level)).cloned().collect()
    }

    /// Sends to anything but the Mac and phone push (there is no other channel left, so no backup message).
    fn other_channels(&self) -> usize {
        self.log.lock().iter().filter(|s| s.targets.iter().any(|t| t != "mac" && t != "push")).count()
    }

    fn record(&self, question: &str) -> Map<String, Value> {
        let st = self.h.core.lock();
        st.waits.all().find(|r| rs(r, "question") == question).cloned().expect("a wait record for the alert")
    }

    fn comments(&self) -> Vec<String> {
        self.board.comments.lock().iter().map(|(_, c)| c.clone()).collect()
    }
}

#[tokio::test]
async fn urgent_goes_out_at_once_even_with_the_board_on_screen_and_the_seen_ping_does_not_close_it() {
    let rig = Rig::new("on-screen", true, None);
    let r = rig.say("The deploy is broken, approve the rollback", true).await.unwrap();
    assert_eq!(r["delivered"], json!(true), "{r}");
    assert!(r.get("helper").is_none(), "the board sent it, not the helper: {r}");
    assert_eq!(r["phones"], json!(1));
    assert!(r.get("telegramBackup").is_none(), "{r}");
    let urgent = rig.sends("urgent");
    assert_eq!(urgent.len(), 1, "sent at once, before any helper wake: {:?}", rig.log.lock());
    assert_eq!(urgent[0].out["everyDevice"], json!(true), "devices with the board on screen get it too");
    let rec = rig.record("The deploy is broken, approve the rollback");
    assert_eq!(rec["toldVia"], json!("direct"));
    assert!(rec["toldAt"].is_string());
    assert!(rig.comments().iter().any(|c| c == "Urgent alert sent to 1 phone and the Mac banner: The deploy is broken, approve the rollback"), "{:?}", rig.comments());

    // The board on screen says "seen" by itself a few seconds later: the alert stays open (14 Dec: closed in 5 s).
    rig.advance(5_000);
    rig.h.core.opened_how("p", "t2", true);
    let rec = rig.record("The deploy is broken, approve the rollback");
    assert!(rec.get("closedAt").is_none_or(Value::is_null) && rec.get("openedAt").is_none_or(Value::is_null), "{rec:?}");

    // The first reminder still comes from the helper's timer, and nothing else goes out at 10 minutes.
    rig.advance(5 * MIN);
    rig.tick().await;
    assert_eq!(rig.sends("reminder").len(), 1, "{:?}", rig.log.lock());
    rig.advance(5 * MIN + 1000);
    rig.tick().await;
    assert_eq!(rig.other_channels(), 0, "{:?}", rig.log.lock());
}

#[tokio::test]
async fn opening_the_task_after_the_send_stops_reminders_and_is_logged() {
    let rig = Rig::new("opened", true, None);
    rig.say("Approve the refund", true).await.unwrap();
    rig.advance(2 * MIN);
    rig.h.core.opened("p", "t2");
    let rec = rig.record("Approve the refund");
    assert_eq!(rec["closedWhy"], json!("opened"), "{rec:?}");
    assert!(rig.comments().iter().any(|c| c == "You opened the urgent alert: Approve the refund"), "{:?}", rig.comments());
    for _ in 0..6 {
        rig.advance(5 * MIN);
        rig.tick().await;
    }
    assert!(rig.sends("reminder").is_empty(), "{:?}", rig.log.lock());
    assert_eq!(rig.other_channels(), 0);
}

#[tokio::test]
async fn two_urgent_alerts_seconds_apart_both_go_out_and_the_helper_never_sends_them_again() {
    let rig = Rig::new("twice", true, None);
    rig.say("First problem", true).await.unwrap();
    rig.advance(3_000);
    rig.say("Second problem", true).await.unwrap();
    rig.advance(3_000);
    rig.say("Second problem", true).await.expect("the same words again are sent again");
    assert_eq!(rig.sends("urgent").len(), 3, "{:?}", rig.log.lock());
    // The helper wakes and tries to alert both itself: it is refused, they were already alerted.
    let keys: Vec<String> = rig.h.core.lock().waits.open().iter().map(|r| rs(r, "key").to_string()).collect();
    assert_eq!(keys.len(), 2, "{keys:?}");
    rig.replies.lock().push(SideCallResult::Ok {
        text: js::stringify(&json!({ "sends": [{ "level": "urgent", "oneLine": "Problems", "why": "x", "itemKeys": keys, "escalation": [{ "channel": "push", "afterMin": 0 }] }], "nextWakeIn": 30, "notes": "", "log": "urgent" })),
        cost_usd: 0.01,
        model: "claude-sonnet".into(),
        by: None,
    });
    rig.h.runner.wake().await;
    assert_eq!(rig.sends("urgent").len(), 3, "no second send from the helper: {:?}", rig.log.lock());
}

#[tokio::test]
async fn non_urgent_keeps_the_10_minute_gap_and_urgent_skips_it() {
    let rig = Rig::new("gap", true, None);
    let r = rig.say("FYI the build is green", false).await.unwrap();
    assert_eq!(r["helper"], json!(true), "non-urgent still goes to the helper: {r}");
    let again = rig.say("Another note", false).await;
    assert_eq!(again.as_ref().err().map(|e| e.0), Some(429), "{again:?}");
    let urgent = rig.say("Now it's on fire", true).await.unwrap();
    assert_eq!(urgent["delivered"], json!(true), "{urgent}");
    rig.advance(10 * MIN + 1);
    assert!(rig.say("Another note", false).await.is_ok());
}

#[tokio::test]
async fn a_refused_or_undelivered_message_does_not_start_the_gap() {
    let rig = Rig::new("refused", false, None);
    let long = "x".repeat(300);
    assert_eq!(rig.say(&long, false).await.err().map(|e| e.0), Some(400));
    // Helper off and every channel fails: nothing went out, so no gap.
    for c in ["mac", "push"] {
        rig.results.lock().insert(c.into(), json!({ "ok": false }));
    }
    let r = rig.say("Short note", false).await.unwrap();
    assert_eq!(r["delivered"], json!(false), "{r}");
    rig.results.lock().clear();
    let r = rig.say("Short note", false).await.unwrap();
    assert_eq!(r["delivered"], json!(true), "{r}");
}

#[tokio::test]
async fn helper_off_urgent_is_sent_the_same_way() {
    let rig = Rig::new("off", false, None);
    let r = rig.say("Server down", true).await.unwrap();
    assert_eq!(r["delivered"], json!(true), "{r}");
    assert_eq!(rig.sends("urgent").len(), 1);
    assert_eq!(rig.sends("urgent")[0].out["everyDevice"], json!(true));
}

#[tokio::test]
async fn at_night_it_waits_for_the_morning_unless_night_alerts_are_allowed() {
    let held = Rig::new("night-held", true, Some(Some(false)));
    let r = held.say("Server down", true).await.unwrap();
    assert_eq!(r["reason"], json!("night"), "{r}");
    assert!(r["heldUntilClock"].as_str().is_some_and(|c| c.len() == 5), "{r}");
    assert!(held.sends("urgent").is_empty(), "{:?}", held.log.lock());
    assert!(held.comments().iter().any(|c| c.starts_with("Urgent alert held until ")), "{:?}", held.comments());

    let allowed = Rig::new("night-allowed", true, Some(Some(true)));
    let r = allowed.say("Server down", true).await.unwrap();
    assert_eq!(r["delivered"], json!(true), "{r}");
    assert_eq!(allowed.sends("urgent").len(), 1);
}

#[tokio::test]
async fn a_real_open_seconds_after_the_send_counts() {
    let rig = Rig::new("tap-soon", true, None);
    rig.say("Approve the refund", true).await.unwrap();
    rig.advance(8_000);
    rig.h.core.opened("p", "t2");
    assert_eq!(rig.record("Approve the refund")["closedWhy"], json!("opened"));
    for _ in 0..6 {
        rig.advance(5 * MIN);
        rig.tick().await;
    }
    assert!(rig.sends("reminder").is_empty(), "{:?}", rig.log.lock());
    assert_eq!(rig.other_channels(), 0);
}

#[tokio::test]
async fn a_night_held_alert_is_not_closed_by_an_open() {
    let rig = Rig::new("night-open", true, Some(Some(false)));
    rig.say("Server down", true).await.unwrap();
    rig.advance(5_000);
    rig.h.core.opened_how("p", "t2", true);
    rig.h.core.opened("p", "t2");
    let rec = rig.record("Server down");
    assert!(rec.get("closedAt").is_none_or(Value::is_null) && rec.get("openedAt").is_none_or(Value::is_null), "it still goes out in the morning: {rec:?}");
}

/// A sign-in alert names its task (15 Dec: stored with `items: []`, so its card couldn't tell which task waits)
/// and the browser it waits in; it waits in the Inbox until the pause ends, then settles as "no longer waiting" (QA
/// 15 Dec: it closed as "opened", so Details said "You opened the ticket").
#[tokio::test]
async fn a_sign_in_alert_carries_its_task_and_settles_when_the_pause_ends() {
    let rig = Rig::new("sign-in", true, None);
    assert!(rig.h.watch.sign_in_waiting("p", "t2", "b_1", "Work", "notion.so", &|| true).await.is_none());
    let m = rig.h.core.lock().messages.list_newest(false).into_iter().next().expect("the stored alert");
    assert_eq!(m["level"], json!("urgent"));
    assert_eq!(m["items"], json!([{ "key": "p/t2|signin:b_1", "board": "p", "boardName": "Product", "ticketId": "t2", "title": "Kitchen quote" }]), "{m:?}");
    assert_eq!(m["signIn"], json!({ "browserId": "b_1", "browserName": "Work", "site": "notion.so" }), "{m:?}");
    let a = rig.h.core.alerts();
    assert_eq!(a.open, 1, "{:?}", a.to_json());
    assert_eq!(a.waiting[0]["ticketId"], json!("t2"));
    assert_eq!(a.waiting[0]["key"], json!("p/t2|signin:b_1"));
    assert_eq!(a.waiting[0]["signIn"]["browserId"], json!("b_1"), "{:?}", a.to_json());

    rig.advance(MIN);
    rig.h.core.sign_in_ended("p", "t2", Some("b_1"));
    let a = rig.h.core.alerts();
    assert_eq!(a.open, 0, "{:?}", a.to_json());
    // Not "opened": the user didn't open the ticket. Details reads "No longer waiting".
    let rec = rig.h.core.lock().waits.get("p/t2|signin:b_1").cloned().expect("the record");
    assert_eq!(rec.get("closedWhy"), Some(&json!("cleared")), "closedWhy says why: {rec:?}");
    let states = rig.h.core.item_states(&m);
    assert_eq!(states["p/t2|signin:b_1"]["how"], json!("done"), "Details reads \"No longer waiting\": {states:?}");
    // No reminder after it settled.
    for _ in 0..4 {
        rig.advance(5 * MIN);
        rig.tick().await;
    }
    assert!(rig.sends("reminder").is_empty(), "{:?}", rig.log.lock());
}

/// The pause ended between the 2-minute tick and the alert (QA 15 Dec: the alert stayed under "Waiting on you"):
/// nothing is sent; and one that ends while the alert is made settles it at once.
#[tokio::test]
async fn a_sign_in_alert_for_a_pause_that_already_ended_does_not_wait() {
    let rig = Rig::new("sign-in-race", true, None);
    assert!(rig.h.watch.sign_in_waiting("p", "t2", "b_1", "Work", "notion.so", &|| false).await.is_none());
    assert_eq!(rig.h.core.alerts().open, 0, "{:?}", rig.h.core.alerts().to_json());
    assert!(rig.h.core.lock().waits.get("p/t2|signin:b_1").is_none(), "no record for a pause that ended");

    let calls = AtomicU64::new(0);
    let still = || calls.fetch_add(1, Ordering::SeqCst) == 0;
    assert!(rig.h.watch.sign_in_waiting("p", "t2", "b_1", "Work", "notion.so", &still).await.is_none());
    let a = rig.h.core.alerts();
    assert_eq!(a.open, 0, "{:?}", a.to_json());
    let rec = rig.h.core.lock().waits.get("p/t2|signin:b_1").cloned().expect("the record");
    assert_eq!(rec.get("closedWhy"), Some(&json!("cleared")), "{rec:?}");
}

/// Two pauses on one ticket at once (its run and a huddle helper, each in its own browser) are two alerts, each
/// naming its own browser, so carry on reaches the browser that really waits; one pause ending settles only its own.
#[tokio::test]
async fn two_sign_in_pauses_on_one_ticket_are_two_alerts_each_with_its_browser() {
    let rig = Rig::new("sign-in-two", true, None);
    assert!(rig.h.watch.sign_in_waiting("p", "t2", "b_1", "Work", "notion.so", &|| true).await.is_none());
    rig.advance(MIN);
    assert!(rig.h.watch.sign_in_waiting("p", "t2", "b_2", "Home", "github.com", &|| true).await.is_none());
    let a = rig.h.core.alerts();
    assert_eq!(a.open, 2, "{:?}", a.to_json());
    let by_key: HashMap<String, String> = a.waiting.iter().map(|w| (w["key"].as_str().unwrap_or("").to_string(), w["signIn"]["browserId"].as_str().unwrap_or("").to_string())).collect();
    assert_eq!(by_key.get("p/t2|signin:b_1").map(String::as_str), Some("b_1"), "{by_key:?}");
    assert_eq!(by_key.get("p/t2|signin:b_2").map(String::as_str), Some("b_2"), "{by_key:?}");

    rig.h.core.sign_in_ended("p", "t2", Some("b_2"));
    let a = rig.h.core.alerts();
    assert_eq!(a.open, 1, "{:?}", a.to_json());
    assert_eq!(a.waiting[0]["signIn"]["browserId"], json!("b_1"));
}

/// An alert stored before each pause got its own (`<slug>/<id>|signin`) still settles once the ticket waits on no
/// sign-in at all.
#[tokio::test]
async fn an_old_sign_in_alert_settles_when_no_pause_is_left() {
    let rig = Rig::new("sign-in-old", true, None);
    let wait = ckanban_board_helper::helper::waits::NewWait {
        board: "p".into(),
        ticket_id: "t2".into(),
        kind: "message".into(),
        identity: "signin".into(),
        question: "sign in".into(),
        label: "sign in".into(),
        since: "2026-12-15T09:00:00.000Z".into(),
        urgent: true,
        why: None,
    };
    rig.h.core.lock().waits.add(&wait, false, Some("direct"));
    assert!(rig.h.watch.sign_in_waiting("p", "t2", "b_1", "Work", "notion.so", &|| true).await.is_none());
    rig.h.core.sign_in_ended("p", "t2", Some("b_1"));
    assert!(rig.h.core.lock().waits.get("p/t2|signin").is_some_and(|r| r.get("closedAt").is_none_or(Value::is_null)), "one browser's end leaves the old record");
    rig.h.core.sign_in_ended("p", "t2", None);
    let rec = rig.h.core.lock().waits.get("p/t2|signin").cloned().expect("the old record");
    assert_eq!(rec.get("closedWhy"), Some(&json!("cleared")), "{rec:?}");
}

#[tokio::test]
async fn a_message_to_send_is_alerted_once_whole_with_send_only_when_the_user_allowed_it() {
    use ckanban_board_helper::helper::waits::{NewWait, send_identity};
    let rig = Rig::new("send", true, None);
    let wait = |cards: &str| NewWait {
        board: "p".into(), ticket_id: "t3".into(), kind: "questions".into(), identity: send_identity(cards), question: "q".into(),
        label: "Send 2 messages?".into(), since: START.into(), urgent: false, why: None,
    };
    rig.h.core.route(wait("m_1:2")).await;
    // The helper is on and still nobody had to word it first.
    let sent = rig.sends("direct");
    assert_eq!(sent.len(), 2, "{sent:?}");
    assert_eq!(sent[0].out["title"], json!("Send to Mei Ling on WhatsApp?"));
    assert_eq!(sent[0].out["body"], json!("The 12th works.\n\nWith cabinet-plan.pdf"));
    assert_eq!(sent[0].out["send"]["buttons"], json!(false), "off until the user decided");
    // Told already: a second look, or one more card beside it, doesn't send them again.
    rig.h.core.route(wait("m_1:2")).await;
    rig.h.core.route(wait("m_1:2,m_2:2")).await;
    assert_eq!(rig.sends("direct").iter().filter(|s| s.out["title"] == json!("Send to Mei Ling on WhatsApp?")).count(), 1);

    let rig = Rig::new("send-on", true, None);
    std::fs::write(rig.dir.join("notify.json"), json!({ "mac": true, "push": true, "sendFromAlerts": true }).to_string()).unwrap();
    rig.h.core.route(wait("m_1:2,m_2:2")).await;
    let sent = rig.sends("direct");
    assert_eq!((&sent[0].out["send"]["buttons"], &sent[0].out["send"]["version"]), (&json!(true), &json!(2)));
    assert_eq!(sent[1].out["send"]["buttons"], json!(false), "a text the alert can't show whole has no Send");
}

/// "Browser logged out" has no ticket: it carries its browser and site, and moves to Handled when the board sees that
/// browser signed in to that site again (21 Dec 2026: it stayed 12 hours after the login was back).
#[tokio::test]
async fn a_logged_out_alert_ends_when_its_browser_is_signed_in_again() {
    let rig = Rig::new("logged-out", true, None);
    let boards = ["Product".to_string()];
    assert!(rig.h.watch.browser_logged_out("b_1", "Work", "WhatsApp", Some("p"), &boards).await.is_none());
    let card = rig.h.core.alerts().waiting[0].clone();
    assert_eq!(card["signIn"], json!({ "browserId": "b_1", "browserName": "Work", "site": "WhatsApp" }));
    assert_eq!((&card["tickets"], &card["ticketId"]), (&json!(0), &Value::Null));

    rig.advance(MIN);
    rig.h.core.browser_signed_in("b_2", "WhatsApp");
    rig.h.core.browser_signed_in("b_1", "x.com");
    assert_eq!(rig.h.core.alerts().open, 1, "another browser or site says nothing about this one");
    rig.h.core.browser_signed_in("b_1", "WhatsApp");
    assert_eq!(rig.h.core.alerts().open, 0);
    let m = rig.h.core.lock().messages.list_newest(false).into_iter().next().expect("the stored alert");
    assert_eq!(m["endedAt"], json!("2026-11-29T03:37:00.000Z"));

    // Logged out once more within the day: a new alert, not a reminder of the one that is over.
    rig.advance(MIN);
    rig.h.watch.browser_logged_out("b_1", "Work", "WhatsApp", Some("p"), &boards).await;
    let a = rig.h.core.alerts();
    assert_eq!((a.open, &a.waiting[0]["reminders"]), (1, &json!(0)));
}

/// A sign-in alert about a ticket is not ended by the browser check: its pause does that.
#[tokio::test]
async fn a_signed_in_browser_leaves_a_waiting_task_alone() {
    let rig = Rig::new("logged-out-task", true, None);
    assert!(rig.h.watch.sign_in_waiting("p", "t2", "b_1", "Work", "WhatsApp", &|| true).await.is_none());
    rig.h.core.browser_signed_in("b_1", "WhatsApp");
    assert_eq!(rig.h.core.alerts().open, 1);
}

/// Where the taps go, and that the "failed" switch silences only the ordinary notice.
#[tokio::test]
async fn automation_alerts_open_their_automation() {
    let rig = Rig::new("automation", true, None);
    rig.h.watch.automation_no_ticket("p", "l1", "Orders", "Choose a saved bot for this task").await;
    rig.h.watch.automation_failing("p", "l1", "Orders", 3, "exit 1").await;
    let (urgent, notice) = (rig.sends("urgent"), rig.sends("message"));
    assert_eq!((urgent.len(), notice.len()), (1, 1));
    for s in [&urgent[0], &notice[0]] {
        assert_eq!(s.out["url"], json!("http://localhost:4000/#/p?automation=l1"));
    }
    assert_eq!(urgent[0].out["everyDevice"], json!(true));
    assert!(notice[0].out.get("everyDevice").is_none());
    let a = rig.h.core.alerts();
    assert_eq!((a.open, &a.waiting[0]["automation"]["name"]), (1, &json!("Orders")));
    rig.h.core.automation_over("p", "l2");
    assert_eq!(rig.h.core.alerts().open, 1);
    rig.h.core.automation_over("p", "l1");
    assert_eq!(rig.h.core.alerts().open, 0);
}

/// The first line has room for only the start of a long reason: the message's text has all of it.
#[tokio::test]
async fn an_automation_alert_tells_the_whole_reason() {
    let rig = Rig::new("automation-long", true, None);
    let why = "Could not write the ticket file: Permission denied (os error 13), in the folder of the board Corner bakery";
    rig.h.watch.automation_no_ticket("p", "l1", "WhatsApp desk watcher", why).await;
    let text = rig.sends("urgent")[0].out["text"].as_str().unwrap().to_string();
    assert!(text.contains(why), "{text}");
}

/// A question of ticket `t2` the watching AI finds urgent, sent now. The night of the rig is made four hours long.
async fn urgent_alert(rig: &Rig, question: &str) {
    let hour = ckanban_board_helper::helper::local::parts(ckanban_core::time::parse_date(START).unwrap()).hour;
    let night = json!({ "start": format!("{:02}:00", (hour + 23) % 24), "end": format!("{:02}:00", (hour + 3) % 24) });
    rig.h.runner.settings.update(&json!({ "night": night })).unwrap();
    let before = rig.sends("urgent").len();
    let wait = NewWait { board: "p".into(), ticket_id: "t2".into(), kind: "questions".into(), identity: format!("questions:{question}"), question: question.into(), label: "Answer 1 question".into(), since: START.into(), urgent: false, why: None };
    let key = rs(&rig.h.core.route(wait).await, "key").to_string();
    rig.replies.lock().push(SideCallResult::Ok {
        text: js::stringify(&json!({ "sends": [{ "level": "urgent", "oneLine": question, "why": "x", "itemKeys": [key], "escalation": [{ "channel": "push", "afterMin": 0 }] }], "nextWakeIn": 30, "notes": "", "log": "urgent" })),
        cost_usd: 0.01,
        model: "claude-sonnet".into(),
        by: None,
    });
    rig.h.runner.wake().await;
    assert_eq!(rig.sends("urgent").len(), before + 1, "the alert itself always goes out: {:?}", rig.log.lock());
}

/// The morning after: the "Was it right to wake you at ...?" messages.
async fn morning(rig: &Rig) -> Vec<String> {
    rig.advance(5 * 60 * MIN);
    rig.tick().await;
    rig.h.core.lock().messages.list_newest(false).iter().filter(|m| rs(m, "oneLine").starts_with("Was it right to wake you")).map(|m| rs(m, "text").to_string()).collect()
}

#[tokio::test]
async fn the_morning_question_comes_only_for_an_alert_that_may_have_woken_the_user() {
    // Minutes between the user's last message and the alert (None: not known, as after a restart); asked in the morning.
    for (name, typed, asked) in [("q-5", Some(5), false), ("q-30", Some(30), false), ("q-40", Some(40), true), ("q-none", None, true)] {
        let rig = Rig::new(name, true, Some(Some(true)));
        if let Some(min) = typed {
            rig.h.core.user_typed();
            rig.advance(min * MIN);
        }
        urgent_alert(&rig, "Server down").await;
        assert_eq!(morning(&rig).await.len(), usize::from(asked), "{name}");
    }
}

#[tokio::test]
async fn a_real_wake_up_stays_asked_about_after_an_alert_while_awake() {
    let rig = Rig::new("q-both", true, Some(Some(true)));
    urgent_alert(&rig, "Server down").await;
    rig.advance(10 * MIN);
    rig.h.core.user_typed();
    rig.advance(5 * MIN);
    urgent_alert(&rig, "Disk full").await;
    let asked = morning(&rig).await;
    assert_eq!(asked.len(), 1, "{asked:?}");
    assert!(asked[0].contains("I woke you for: Server down"), "{asked:?}");
}

const CODE: &str = "0123456789abcdef0123456789abcdef";

#[tokio::test]
async fn who_watches_the_alerts_goes_by_its_handle_never_by_its_code() {
    let rig = Rig::new("handle", true, None);
    let card = |handle: Option<&str>, name: &str| {
        let mut by = json!({ "name": name, "label": "Claude", "face": null, "ai": "claude" });
        if let Some(h) = handle {
            by["handle"] = h.into();
        }
        rig.h.core.set_alerts_job(Some(by), None);
    };
    card(Some("claude"), CODE);
    assert_eq!(rig.h.core.who(), "@claude");
    // What is stored and what the page finds the face with stays as it was.
    assert_eq!(rig.h.core.job_by(), Some(json!({ "name": CODE, "label": "Claude", "face": null })));
    rig.say("FYI the build is green", false).await.unwrap();
    assert_eq!(rig.comments(), ["Passed to @claude: FYI the build is green"]);
    let line = rig.h.runner.status().await["line"].as_str().unwrap().to_string();
    assert!(line.starts_with("@claude is watching, "), "{line}");
    // Renamed: the next look brings the new handle.
    card(Some("scout"), CODE);
    assert_eq!(rig.h.core.who(), "@scout");
    // Only a code is known.
    card(None, CODE);
    assert_eq!(rig.h.core.who(), "your teammate");
    card(Some(CODE), CODE);
    assert_eq!(rig.h.core.who(), "your teammate");
    // A teammate from before personal ones: its name is its handle.
    card(None, "owl");
    assert_eq!(rig.h.core.who(), "@owl");
    rig.h.core.set_alerts_job(None, None);
    assert_eq!(rig.h.core.who(), "your teammate");
}

/// A page opened right after a start asks before anybody is known: it hears about it once, not at every look.
#[tokio::test]
async fn pages_hear_who_watches_the_alerts_only_when_it_changed() {
    let rig = Rig::new("told", true, None);
    let heard = Arc::new(AtomicU64::new(0));
    let n = heard.clone();
    rig.bus.on(move |e| {
        if e.ty == "helper.updated" {
            n.fetch_add(1, Ordering::SeqCst);
        }
    });
    let by = |handle: &str, ai: &str| Some(json!({ "name": CODE, "label": "Claude", "face": null, "ai": ai, "handle": handle }));
    let off = || Some("Claude isn't signed in.".to_string());
    for (what, by, off, want) in [
        ("nobody yet, as before", None, None, 0),
        ("known", by("claude", "claude"), None, 1),
        ("the same", by("claude", "claude"), None, 1),
        ("renamed", by("scout", "claude"), None, 2),
        ("another AI", by("scout", "codex"), None, 3),
        ("off", by("scout", "codex"), off(), 4),
        ("still off", by("scout", "codex"), off(), 4),
        ("on again", by("scout", "codex"), None, 5),
        ("nobody", None, None, 6),
        ("still nobody", None, None, 6),
    ] {
        rig.h.set_alerts_job(by, off);
        assert_eq!(heard.load(Ordering::SeqCst), want, "{what}");
    }
    assert_eq!(rig.h.core.job_by(), None);
}

#[test]
fn a_stored_message_with_a_code_shows_the_label() {
    let line = |by: Value| {
        let m = json!({ "level": "pause", "oneLine": "x", "items": [], "by": by });
        ckanban_board_helper::helper::messages::row_lines(m.as_object().unwrap()).1
    };
    assert_eq!(line(json!({ "name": CODE, "label": "Claude" })), "@Claude can't run right now, so you get each wait directly");
    assert_eq!(line(json!({ "name": CODE })), "Your teammate can't run right now, so you get each wait directly");
    assert_eq!(line(json!({ "name": "owl", "label": "Owl" })), "@owl can't run right now, so you get each wait directly");
    assert_eq!(line(Value::Null), "Your teammate can't run right now, so you get each wait directly");
}

/// An urgent wait of this ticket, already told.
fn wait_on(rig: &Rig, id: &str, identity: &str) -> Map<String, Value> {
    let w = NewWait { board: "p".into(), ticket_id: id.into(), kind: "review".into(), identity: identity.into(), question: String::new(), label: String::new(), since: String::new(), urgent: true, why: None };
    rig.h.core.lock().waits.add(&w, false, Some("helper"))
}

/// One alert about t2 and t3, both waiting. Its id and the two keys.
fn shared_alert(rig: &Rig) -> (String, String, String) {
    use ckanban_board_helper::helper::messages::NewMessage;
    let recs: Vec<_> = ["t2", "t3"].iter().map(|id| wait_on(rig, id, "review")).collect();
    let mut m = NewMessage::new("urgent", "Two things wait", "Two things wait");
    m.items = recs.iter().map(|r| rig.h.core.item(r)).collect();
    let id = rs(&rig.h.core.add_message(m), "id").to_string();
    let plan = json!([{ "channel": "push", "dueAt": START, "sentAt": START, "messageId": id }, { "channel": "push", "dueAt": "2026-11-29T03:46:00.000Z" }]);
    for r in &recs {
        rig.h.core.lock().waits.update(rs(r, "key"), vec![("messageId", id.clone().into()), ("remindUntil", "2026-11-29T05:36:00.000Z".into()), ("reminders", plan.clone())]);
    }
    (id, rs(&recs[0], "key").into(), rs(&recs[1], "key").into())
}

fn still_waiting(rig: &Rig) -> Vec<String> {
    let a = rig.h.core.alerts();
    assert_eq!(a.open, rig.h.core.open_alerts(), "the count alone is the same");
    a.waiting.iter().flat_map(|c| c["each"].as_array().cloned().unwrap_or_default()).map(|e| e["ticketId"].as_str().unwrap().to_string()).collect()
}

#[tokio::test]
async fn stopping_one_ticket_of_a_shared_alert_leaves_the_other_waiting() {
    for urgent in [true, false] {
        let rig = Rig::new(if urgent { "shared-stop" } else { "shared-calm" }, true, None);
        let (id, k2, k3) = shared_alert(&rig);
        let stop = |id: &str, key: Option<&str>| if urgent { rig.h.runner.got_it(id, key) } else { rig.h.runner.not_urgent(id, key) }.unwrap();
        assert_eq!(still_waiting(&rig), ["t2", "t3"]);
        rig.advance(MIN);
        assert_eq!(stop(&id, Some(&k2))["stopped"], json!(1));
        assert_eq!(still_waiting(&rig), ["t3"], "the tapped one settles, the other stays");
        // Its reminder still comes, about that ticket alone.
        rig.advance(10 * MIN);
        rig.tick().await;
        assert_eq!(rig.sends("reminder").len(), 1);
        assert_eq!(still_waiting(&rig), ["t3"]);
        // The page sends the alert's newest message, here that reminder. The last tap ends the whole alert.
        let newest = rig.h.core.alerts().waiting[0]["id"].as_str().unwrap().to_string();
        assert_ne!(newest, id);
        assert_eq!(stop(&newest, Some(&k3))["text"].as_str().unwrap().contains("Cabinet"), true);
        assert_eq!(rig.h.core.alerts().open, 0);
        assert_eq!(rig.h.core.message(&id).unwrap()["tapped"]["how"], json!(if urgent { "got-it" } else { "not-urgent" }), "the alert's own page has no buttons left");
    }
}

#[tokio::test]
async fn a_shared_alerts_own_page_still_stops_all_of_it() {
    let rig = Rig::new("shared-all", true, None);
    let (id, ..) = shared_alert(&rig);
    assert_eq!(rig.h.runner.got_it(&id, None).unwrap()["stopped"], json!(2));
    assert_eq!(rig.h.core.alerts().open, 0);
}

#[tokio::test]
async fn a_ticket_the_newest_reminder_leaves_out_can_be_stopped_too() {
    let rig = Rig::new("shared-late", true, None);
    let (id, k2, k3) = shared_alert(&rig);
    // Only t2 still had a reminder to come: the newest message is about it alone, and t3 still shows its own row.
    rig.h.core.lock().waits.update(&k3, vec![("reminders", json!([]))]);
    rig.advance(10 * MIN);
    rig.tick().await;
    let newest = rig.h.core.alerts().waiting[0]["id"].as_str().unwrap().to_string();
    assert_eq!(still_waiting(&rig), ["t2", "t3"]);
    rig.h.runner.got_it(&newest, Some(&k3)).unwrap();
    assert_eq!(still_waiting(&rig), ["t2"]);
    assert_eq!(rig.h.core.lock().waits.get(&k2).unwrap()["remindersStopped"], json!("expired"), "ended by its last reminder, not by the tap");
    // The other one is answered later: the alert is over, and its own page has no buttons left either.
    rig.h.core.lock().waits.close(&[k2], "answered");
    assert_eq!(rig.h.core.alerts().open, 0);
    assert_eq!(rig.h.core.with_states(&rig.h.core.message(&id).unwrap())["tapped"]["how"], json!("got-it"));
}

/// A message about these waits, as the helper sends one.
fn message_about(rig: &Rig, level: &str, keys: &[&str]) -> String {
    use ckanban_board_helper::helper::messages::NewMessage;
    let recs: Vec<_> = keys.iter().map(|k| rig.h.core.lock().waits.get(k).cloned().unwrap()).collect();
    let mut m = NewMessage::new(level, "Again", "Again");
    m.items = recs.iter().map(|r| rig.h.core.item(r)).collect();
    rs(&rig.h.core.add_message(m), "id").to_string()
}

/// A sent alert and a reminder still to come at `due` (hours and minutes).
fn reminder_due(alert: &str, due: &str) -> Value {
    json!([{ "channel": "push", "dueAt": START, "sentAt": START, "messageId": alert }, { "channel": "push", "dueAt": format!("2026-11-29T{due}:00.000Z") }])
}

#[tokio::test]
async fn stopping_on_a_reminders_own_page_leaves_a_ticket_it_does_not_name() {
    let rig = Rig::new("shared-reminder-page", true, None);
    let (id, _, k3) = shared_alert(&rig);
    // t3's reminder comes later, so the first one is about t2 alone.
    rig.h.core.lock().waits.update(&k3, vec![("reminders", reminder_due(&id, "04:06"))]);
    rig.advance(10 * MIN);
    rig.tick().await;
    let newest = rig.h.core.alerts().waiting[0]["id"].as_str().unwrap().to_string();
    assert_ne!(newest, id);
    rig.h.runner.got_it(&newest, None).unwrap();
    assert_eq!(still_waiting(&rig), ["t3"]);
    // The alert's own page names both: it stops the rest.
    rig.advance(MIN);
    rig.h.runner.got_it(&id, None).unwrap();
    assert_eq!(rig.h.core.alerts().open, 0);
}

#[tokio::test]
async fn stopping_a_second_alert_about_one_ticket_leaves_the_first_ones_other_ticket() {
    let rig = Rig::new("shared-second", true, None);
    let (first, k2, _) = shared_alert(&rig);
    rig.advance(MIN);
    let second = message_about(&rig, "urgent", &[&k2]);
    let at = "2026-11-29T03:37:00.000Z";
    rig.h.core.lock().waits.update(&k2, vec![("messageId", second.clone().into()), ("reminders", json!([{ "channel": "push", "dueAt": START, "sentAt": START, "messageId": first }, { "channel": "push", "dueAt": at, "sentAt": at, "messageId": second }]))]);
    rig.advance(MIN);
    rig.h.runner.got_it(&second, Some(&k2)).unwrap();
    assert_eq!(still_waiting(&rig), ["t3"]);
}

#[tokio::test]
async fn stopping_a_tickets_row_stops_every_wait_of_that_ticket() {
    for urgent in [true, false] {
        for from_reminder in [false, true] {
            let rig = Rig::new(&format!("shared-two-waits-{urgent}-{from_reminder}"), true, None);
            let [k2, k2b, k3] = [("t2", "review"), ("t2", "other"), ("t3", "review")].map(|(t, what)| rs(&wait_on(&rig, t, what), "key").to_string());
            let id = message_about(&rig, "urgent", &[&k2, &k2b, &k3]);
            // With `from_reminder` the newest message is a reminder about t3 alone.
            for (k, due) in [(&k2, "04:06"), (&k2b, "04:06"), (&k3, if from_reminder { "03:46" } else { "04:06" })] {
                rig.h.core.lock().waits.update(k, vec![("messageId", id.clone().into()), ("remindUntil", "2026-11-29T05:36:00.000Z".into()), ("reminders", reminder_due(&id, due))]);
            }
            rig.advance(10 * MIN);
            rig.tick().await;
            let newest = rig.h.core.alerts().waiting[0]["id"].as_str().unwrap().to_string();
            assert_eq!(newest != id, from_reminder);
            let a = if urgent { rig.h.runner.got_it(&newest, Some(&k2b)) } else { rig.h.runner.not_urgent(&newest, Some(&k2b)) }.unwrap();
            let pending = |k: &str| ckanban_board_helper::helper::waits::pending(rig.h.core.lock().waits.get(k).unwrap());
            assert!(!pending(&k2) && !pending(&k2b), "no reminder of this ticket is left");
            assert_eq!(a["text"].as_str().unwrap().matches("Kitchen").count(), 1, "names the ticket once: {a}");
            assert_eq!(pending(&k3), !from_reminder, "the other ticket's stay");
            assert_eq!(still_waiting(&rig), ["t3"]);
        }
    }
}

#[tokio::test]
async fn a_visits_sign_in_alert_has_no_ticket_opens_its_chat_and_ends_with_the_pause() {
    let rig = Rig::new("visit-sign-in", true, None);
    let last = |rig: &Rig| rig.h.core.lock().messages.list_newest(false).into_iter().next().expect("the stored alert");
    assert!(rig.h.watch.trip_sign_in_waiting("ab12", "p", "trip00000001", "b_1", "Work", "notion.so", &|| true).await.is_none());
    let m = last(&rig);
    assert_eq!(m["signIn"], json!({ "browserId": "b_1", "browserName": "Work", "site": "notion.so", "chat": "ab12", "visit": "p/trip00000001" }));
    assert!(m.get("items").and_then(Value::as_array).is_none_or(|l| l.is_empty()) && m.get("endedAt").is_none(), "{m:?}");
    rig.h.core.trip_sign_in_ended("p", "trip00000001", Some("b_2"));
    assert!(last(&rig).get("endedAt").is_none(), "another browser's");
    rig.h.core.trip_sign_in_ended("p", "trip00000001", Some("b_1"));
    assert!(last(&rig).get("endedAt").is_some());
    // A crash leaves one: the next start ends it.
    assert!(rig.h.watch.trip_sign_in_waiting("ab12", "p", "trip00000002", "b_1", "Work", "notion.so", &|| true).await.is_none());
    assert!(last(&rig).get("endedAt").is_none());
    rig.h.core.trip_sign_ins_over();
    assert!(last(&rig).get("endedAt").is_some());
}
