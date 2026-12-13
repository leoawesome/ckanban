//! Telegram is a backup for urgent alerts: nothing when the alert goes out, one message about 10 minutes later when
//! the alert is still unopened (ticket not opened, no Got it or Not urgent tap), at once when phone push failed, and
//! never twice for one alert, even after a restart.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use ckanban_board_helper::bus::Bus;
use ckanban_board_helper::helper::board::{Facts, HelperBoard};
use ckanban_board_helper::helper::channels::Sender;
use ckanban_board_helper::helper::runner::SideFn;
use ckanban_board_helper::helper::waits::NewWait;
use ckanban_board_helper::helper::{Helper, notify_settings};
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

/// One send the helper asked for: the message and the channels it went to.
#[derive(Clone, Debug)]
struct Sent {
    out: Value,
    targets: Vec<String>,
}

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
                    let r = results.get(c).cloned().unwrap_or(json!({ "ok": true }));
                    let ok = r["ok"].as_bool().unwrap_or(false);
                    json!({ "channel": c, "ok": ok, "error": if ok { Value::Null } else { Value::String(format!("{c} failed")) } })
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
const TOKEN: &str = "123456789:AAHfakeFAKEfakeFAKEfakeFAKEfake_1234";

struct Rig {
    h: Arc<Helper>,
    clock: Arc<AtomicU64>,
    replies: Arc<Mutex<Vec<SideCallResult>>>,
    log: Arc<Mutex<Vec<Sent>>>,
    results: Arc<Mutex<Map<String, Value>>>,
    board: Arc<FakeBoard>,
    side: SideFn,
    now: Arc<dyn Fn() -> f64 + Send + Sync>,
    dir: std::path::PathBuf,
}

impl Drop for Rig {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

impl Rig {
    fn new(name: &str) -> Rig {
        let dir = std::env::temp_dir().join(format!("helper-tg-backup-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let start = ckanban_core::time::parse_date("2026-11-29T03:36:00.000Z").unwrap();
        // A one-hour night twelve hours away in local time, so no step here falls in it (see helper_opened.rs).
        let h = (ckanban_board_helper::helper::local::parts(start).hour + 12) % 24;
        let night = json!({ "night": { "start": format!("{h:02}:00"), "end": format!("{:02}:00", (h + 1) % 24) } });
        std::fs::write(dir.join("helper.json"), night.to_string()).unwrap();
        let settings = json!({ "mac": true, "push": true, "helper": true, "telegram": { "on": true, "token": TOKEN, "chatId": 42 } });
        notify_settings::write_notify(&dir, &notify_settings::normalize_from_file(&settings).unwrap()).unwrap();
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
        let results = Arc::new(Mutex::new(json!({ "mac": { "ok": true }, "push": { "ok": true }, "telegram": { "ok": true } }).as_object().unwrap().clone()));
        let log = Arc::new(Mutex::new(Vec::new()));
        let h = Helper::with_clock(&dir, board.clone(), Arc::new(FakeSender { results: results.clone(), log: log.clone() }), side.clone(), Arc::new(Bus::new()), None, now.clone());
        Rig { h, clock, replies, log, results, board, side, now, dir }
    }

    /// The board restarts: a new helper on the same files.
    fn restart(&mut self) {
        self.h = Helper::with_clock(&self.dir, self.board.clone(), Arc::new(FakeSender { results: self.results.clone(), log: self.log.clone() }), self.side.clone(), Arc::new(Bus::new()), None, self.now.clone());
    }

    fn advance(&self, ms: u64) {
        self.clock.fetch_add(ms, Ordering::SeqCst);
    }

    /// Both timers: the helper's (reminders) and the board's safety net (where the backup goes out).
    async fn tick(&self) {
        self.h.runner.tick().await;
        self.h.core.tick().await;
    }

    /// Sends that went to Telegram.
    fn telegram(&self) -> Vec<Value> {
        self.log.lock().iter().filter(|s| s.targets.iter().any(|t| t == "telegram")).map(|s| s.out.clone()).collect()
    }

    /// An urgent review wait on t2, alerted on push now; the helper even plans a Telegram reminder at +10 minutes.
    async fn urgent_alert(&self) -> String {
        let w = NewWait { board: "p".into(), ticket_id: "t2".into(), kind: "review".into(), identity: "review".into(), question: "Check the quote".into(), label: "Review".into(), since: "2026-11-29T03:30:00.000Z".into(), urgent: true, why: Some("client waits".into()) };
        self.h.core.route(w).await;
        self.replies.lock().push(SideCallResult::Ok {
            text: js::stringify(&json!({ "sends": [{ "level": "urgent", "oneLine": "Kitchen quote needs your review", "why": "client waits", "itemKeys": [KEY], "escalation": [{ "channel": "push", "afterMin": 0 }, { "channel": "telegram", "afterMin": 10 }, { "channel": "push", "afterMin": 25 }] }], "nextWakeIn": 30, "notes": "", "log": "urgent" })),
            cost_usd: 0.01,
            model: "claude-sonnet".into(),
        });
        self.h.runner.tick().await;
        let alert = self.h.core.lock().messages.list_newest(true).into_iter().find(|m| m.get("level").and_then(Value::as_str) == Some("urgent")).expect("the urgent alert went out");
        alert["id"].as_str().unwrap().to_string()
    }
}

#[tokio::test]
async fn unopened_gets_one_telegram_message_after_10_minutes_and_no_more() {
    let mut rig = Rig::new("unopened");
    let id = rig.urgent_alert().await;
    assert!(rig.telegram().is_empty(), "nothing on Telegram when the alert goes out: {:?}", rig.telegram());
    assert!(rig.log.lock().iter().any(|s| s.targets == ["push"]), "the alert went to the phone");
    rig.advance(9 * MIN);
    rig.tick().await;
    assert!(rig.telegram().is_empty(), "not before 10 minutes");
    // Kept on the wait record, so a restart in between still sends it once.
    rig.restart();
    rig.advance(MIN + 1000);
    rig.tick().await;
    let tg = rig.telegram();
    assert_eq!(tg.len(), 1, "{tg:?}");
    assert_eq!(tg[0]["messageId"], json!(id), "the backup is the alert itself (replies and Got it work on it)");
    assert_eq!(tg[0]["urgent"], json!(true));
    let text = tg[0]["text"].as_str().unwrap();
    assert!(text.starts_with("Not opened after 10 minutes"), "{text}");
    assert!(text.contains("http://localhost:4000/#/p/t2"), "it links the ticket: {text}");
    // Every later reminder goes to the phone and the Mac, never Telegram; and a restart doesn't send it again.
    rig.restart();
    for _ in 0..12 {
        rig.advance(10 * MIN);
        rig.tick().await;
    }
    assert_eq!(rig.telegram().len(), 1, "{:?}", rig.telegram());
    assert!(rig.log.lock().iter().filter(|s| s.out["level"] == json!("reminder")).count() >= 1, "reminders still go out elsewhere");
    let rec = rig.h.core.lock().waits.get(KEY).cloned().unwrap();
    assert!(rec["telegramBackup"]["sentAt"].is_string() && rec["telegramBackup"].get("skipped").is_none(), "{rec:?}");
}

#[tokio::test]
async fn opened_within_10_minutes_sends_nothing_to_telegram() {
    let rig = Rig::new("opened");
    rig.urgent_alert().await;
    rig.advance(4 * MIN);
    rig.h.core.opened("p", "t2");
    for _ in 0..6 {
        rig.advance(5 * MIN);
        rig.tick().await;
    }
    assert!(rig.telegram().is_empty(), "{:?}", rig.telegram());
    let rec = rig.h.core.lock().waits.get(KEY).cloned().unwrap();
    assert_eq!(rec["telegramBackup"]["skipped"], json!("handled"), "{rec:?}");
}

#[tokio::test]
async fn got_it_or_not_urgent_sends_nothing_to_telegram() {
    for how in ["got-it", "not-urgent"] {
        let rig = Rig::new(how);
        let id = rig.urgent_alert().await;
        rig.advance(3 * MIN);
        if how == "got-it" { rig.h.runner.got_it(&id, None).unwrap() } else { rig.h.runner.not_urgent(&id, None).unwrap() };
        for _ in 0..6 {
            rig.advance(5 * MIN);
            rig.tick().await;
        }
        assert!(rig.telegram().is_empty(), "{how}: {:?}", rig.telegram());
    }
}

#[tokio::test]
async fn push_failed_sends_the_backup_at_once() {
    let rig = Rig::new("push-failed");
    rig.results.lock().insert("push".into(), json!({ "ok": false }));
    let id = rig.urgent_alert().await;
    assert!(rig.telegram().is_empty(), "the alert itself never goes to Telegram");
    rig.h.core.tick().await;
    let tg = rig.telegram();
    assert_eq!(tg.len(), 1, "{tg:?}");
    assert_eq!(tg[0]["messageId"], json!(id));
    assert!(tg[0]["text"].as_str().unwrap().starts_with("Your phone didn't get this urgent alert"), "{tg:?}");
    for _ in 0..8 {
        rig.advance(10 * MIN);
        rig.tick().await;
    }
    assert_eq!(rig.telegram().len(), 1);
}

#[tokio::test]
async fn telegram_off_plans_no_backup() {
    let rig = Rig::new("off");
    let settings = json!({ "mac": true, "push": true, "helper": true, "telegram": { "on": false, "token": TOKEN, "chatId": 42 } });
    notify_settings::write_notify(&rig.dir, &notify_settings::normalize_from_file(&settings).unwrap()).unwrap();
    rig.urgent_alert().await;
    let rec = rig.h.core.lock().waits.get(KEY).cloned().unwrap();
    assert!(rec.get("telegramBackup").is_none(), "{rec:?}");
}

#[tokio::test]
async fn the_practice_alert_gets_one_telegram_backup_unless_tapped() {
    let rig = Rig::new("practice");
    rig.h.runner.practice().await.unwrap();
    for _ in 0..9 {
        rig.advance(MIN);
        rig.tick().await;
    }
    assert!(rig.telegram().is_empty(), "the practice alert and its reminder stay off Telegram: {:?}", rig.telegram());
    for _ in 0..5 {
        rig.advance(MIN);
        rig.tick().await;
    }
    let tg = rig.telegram();
    assert_eq!(tg.len(), 1, "{tg:?}");
    assert_eq!(tg[0]["practice"], json!(true));

    let tapped = Rig::new("practice-tapped");
    let id = tapped.h.runner.practice().await.unwrap()["messageId"].as_str().unwrap().to_string();
    tapped.advance(2 * MIN);
    tapped.h.runner.got_it(&id, None).unwrap();
    for _ in 0..12 {
        tapped.advance(MIN);
        tapped.tick().await;
    }
    assert!(tapped.telegram().is_empty(), "{:?}", tapped.telegram());
}
