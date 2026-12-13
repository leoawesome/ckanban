//! Telegram's one-tap buttons and Confirm rules, against a local fake Bot API (nothing leaves this Mac): Mark done
//! and Reopen on a Review alert, Retry and Stop on failed, blocked, cap-hit and stalled alerts (with the cap line), a
//! typed reply to a failed alert sent at once while a reply to a Review alert keeps its Confirm, and the front desk's
//! Review-to-Done move without a Confirm.

use std::collections::{HashMap, HashSet};
use std::convert::Infallible;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, OnceLock};

use bytes::Bytes;
use ckanban_board_helper::bus::Bus;
use ckanban_board_helper::helper::Helper;
use ckanban_board_helper::helper::board::{Facts, HelperBoard};
use ckanban_board_helper::helper::channels::Sender;
use ckanban_board_helper::helper::messages::NewMessage;
use ckanban_board_helper::helper::runner::SideFn;
use ckanban_board_helper::helper::waits::NewWait;
use ckanban_board_helper::index::store::BoardList;
use ckanban_board_helper::index::ticket::Tk;
use ckanban_board_helper::quickchat::QuickChats;
use ckanban_board_helper::runs::side_call::SideCallResult;
use ckanban_board_helper::telegram::{Env, Telegram, buttons, text};
use futures_util::future::BoxFuture;
use http_body_util::{BodyExt, Full};
use parking_lot::Mutex;
use serde_json::{Map, Value, json};

const TOKEN: &str = "123456789:AAHfakeFAKEfakeFAKEfakeFAKEfake_1234";
const SLUG: &str = "p";

/// The fake Bot API, one for the whole file (its own thread and runtime): every call as (method, body).
struct Api {
    calls: Arc<Mutex<Vec<(String, Value)>>>,
}

fn api() -> &'static Api {
    static API: OnceLock<Api> = OnceLock::new();
    API.get_or_init(|| {
        let calls: Arc<Mutex<Vec<(String, Value)>>> = Arc::new(Mutex::new(Vec::new()));
        let c = calls.clone();
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let rt = tokio::runtime::Runtime::new().unwrap();
            rt.block_on(async move {
                let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                tx.send(l.local_addr().unwrap().port()).unwrap();
                let next = Arc::new(AtomicI64::new(1000));
                loop {
                    let Ok((sock, _)) = l.accept().await else { continue };
                    let (c, next) = (c.clone(), next.clone());
                    tokio::spawn(async move {
                        let svc = hyper::service::service_fn(move |req: hyper::Request<hyper::body::Incoming>| {
                            let (c, next) = (c.clone(), next.clone());
                            async move {
                                let method = req.uri().path().rsplit('/').next().unwrap_or("").to_string();
                                let body = req.into_body().collect().await.map(|b| b.to_bytes()).unwrap_or_default();
                                let v: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
                                // The message id is written into the recorded body, so a test finds its own messages' ids.
                                let mut v = v;
                                let result = if method == "sendMessage" {
                                    let id = next.fetch_add(1, Ordering::SeqCst);
                                    v["_id"] = id.into();
                                    json!({ "message_id": id, "chat": { "id": v["chat_id"] } })
                                } else {
                                    json!(true)
                                };
                                c.lock().push((method.clone(), v.clone()));
                                Ok::<_, Infallible>(hyper::Response::new(Full::new(Bytes::from(json!({ "ok": true, "result": result }).to_string()))))
                            }
                        });
                        let _ = hyper::server::conn::http1::Builder::new().serve_connection(hyper_util::rt::TokioIo::new(sock), svc).await;
                    });
                }
            });
        });
        let port = rx.recv().unwrap();
        // Set once, before any test talks to Telegram; every test reads the same value.
        unsafe { std::env::set_var("CKANBAN_TELEGRAM_URL", format!("http://127.0.0.1:{port}")) };
        Api { calls }
    })
}

/// Calls in one chat (each test has its own), oldest first.
fn calls_in(chat: i64) -> Vec<(String, Value)> {
    api().calls.lock().iter().filter(|(_, b)| b.get("chat_id").and_then(Value::as_i64) == Some(chat)).cloned().collect()
}

fn sent(chat: i64) -> Vec<Value> {
    calls_in(chat).into_iter().filter(|(m, _)| m == "sendMessage").map(|(_, b)| b).collect()
}

fn edits(chat: i64) -> Vec<Value> {
    calls_in(chat).into_iter().filter(|(m, _)| m == "editMessageText").map(|(_, b)| b).collect()
}

fn datas(b: &Value) -> Vec<String> {
    b["reply_markup"]["inline_keyboard"].as_array().into_iter().flatten().flat_map(|r| r.as_array().cloned().unwrap_or_default()).filter_map(|x| x["callback_data"].as_str().map(str::to_string)).collect()
}

fn labels(b: &Value) -> Vec<String> {
    b["reply_markup"]["inline_keyboard"].as_array().into_iter().flatten().flat_map(|r| r.as_array().cloned().unwrap_or_default()).filter_map(|x| x["text"].as_str().map(str::to_string)).collect()
}

struct FakeBoard {
    tickets: Mutex<HashMap<String, Value>>,
    running: Mutex<HashSet<String>>,
}

impl HelperBoard for FakeBoard {
    fn ticket(&self, slug: &str, id: &str) -> Option<Arc<Tk>> {
        if slug != SLUG {
            return None;
        }
        self.tickets.lock().get(id).map(|v| Arc::new(Tk::from_json(v.as_object().unwrap().clone(), false)))
    }
    fn list(&self, slug: &str) -> Arc<BoardList> {
        Arc::new(BoardList::new(slug, vec![], 0))
    }
    fn profiles(&self) -> Vec<(String, String)> {
        vec![(SLUG.into(), "Product".into())]
    }
    fn has_profile(&self, slug: &str) -> bool {
        slug == SLUG
    }
    fn board_name(&self, _: &str) -> String {
        "Product".into()
    }
    fn session(&self, sid: &str) -> Option<Value> {
        // A ticket on this session has an open question form (asking "q", like `Rig::alert`'s wait).
        (sid == "s-form").then(|| json!({ "openForm": [{ "question": "q", "header": "Q", "options": [{ "label": "Yes" }, { "label": "No" }], "multiSelect": false }] }))
    }
    fn running(&self, _: &str, id: &str) -> bool {
        self.running.lock().contains(id)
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

/// What Telegram asked of the board.
#[derive(Default)]
struct Asked {
    replays: Vec<(String, String, Value)>,
    chats: Vec<(String, String, Value)>,
    patches: Vec<Value>,
}

struct FakeEnv {
    asked: Arc<Mutex<Asked>>,
    board: Arc<FakeBoard>,
}

impl Env for FakeEnv {
    fn profile_path(&self, _: &str) -> Option<String> {
        None
    }
    fn schedule(&self, _: &str, _: &str) -> Option<Value> {
        None
    }
    fn job(&self, _: &str, _: &str) -> Option<Value> {
        None
    }
    fn chat_from_telegram(&self, _: &str, id: &str, text: &str, from: Value) -> BoxFuture<'static, Result<bool, String>> {
        self.asked.lock().chats.push((id.into(), text.into(), from));
        Box::pin(async { Ok(true) })
    }
    fn patch_telegram(&self, _: &str, _: &str, patch: Value) {
        self.asked.lock().patches.push(patch);
    }
    fn drop_telegram_queued(&self) -> usize {
        0
    }
    fn chats(&self) -> Option<Arc<QuickChats>> {
        None
    }
    fn replay(&self, method: String, path: String, body: Value) -> BoxFuture<'static, (u16, Value)> {
        self.asked.lock().replays.push((method.clone(), path.clone(), body.clone()));
        // The board's move: the ticket's status follows the PATCH.
        if method == "PATCH"
            && let Some(st) = body.get("status").and_then(Value::as_str)
            && let Some(id) = path.rsplit('/').next()
            && let Some(t) = self.board.tickets.lock().get_mut(id)
        {
            t["status"] = st.into();
        }
        Box::pin(async { (200, json!({ "stopped": true })) })
    }
}

struct Rig {
    tg: Arc<Telegram>,
    h: Arc<Helper>,
    board: Arc<FakeBoard>,
    asked: Arc<Mutex<Asked>>,
    chat: i64,
    update: AtomicI64,
    _dir: tempfile::TempDir,
}

impl Rig {
    fn new(chat: i64) -> Rig {
        api();
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("notify.json"), json!({ "telegram": { "on": true, "token": TOKEN, "chatId": chat, "takeMessages": true } }).to_string()).unwrap();
        let board = Arc::new(FakeBoard { tickets: Mutex::new(HashMap::new()), running: Mutex::new(HashSet::new()) });
        let side: SideFn = Arc::new(|_| Box::pin(async { SideCallResult::Err { error: "no side calls here".into(), cost_usd: None } }));
        let h = Helper::new(dir.path(), board.clone(), Arc::new(NoSend), side, Arc::new(Bus::new()), None);
        let asked = Arc::new(Mutex::new(Asked::default()));
        let env = Arc::new(FakeEnv { asked: asked.clone(), board: board.clone() });
        let tg = Telegram::with(dir.path(), h.clone(), env, 0.0, false);
        Rig { tg, h, board, asked, chat, update: AtomicI64::new(1), _dir: dir }
    }

    fn ticket(&self, id: &str, extra: Value) {
        let mut t = json!({ "id": id, "title": format!("Ticket {id}"), "status": "review", "createdAt": "2026-12-01T10:00:00.000Z", "updatedAt": "2026-12-01T10:00:00.000Z" });
        for (k, v) in extra.as_object().unwrap() {
            t[k] = v.clone();
        }
        self.board.tickets.lock().insert(id.into(), t);
    }

    /// A wait of this kind on the ticket and an urgent alert about it in Telegram: (stored message id, sent body,
    /// Telegram's message id).
    async fn alert(&self, id: &str, kind: &str) -> (String, Value, i64) {
        let w = NewWait { board: SLUG.into(), ticket_id: id.into(), kind: kind.into(), identity: kind.into(), question: "q".into(), label: kind.into(), since: "2026-12-01T10:00:00.000Z".into(), urgent: true, why: None };
        let rec = self.h.core.lock().waits.add(&w, false, None);
        let key = rec["key"].as_str().unwrap().to_string();
        let mut m = NewMessage::new("urgent", format!("Ticket {id}: {kind}"), format!("Ticket {id} needs you ({kind})."));
        m.items = vec![json!({ "key": key, "board": SLUG, "ticketId": id, "title": format!("Ticket {id}") })];
        let msg = self.h.core.add_message(m);
        let mid = msg["id"].as_str().unwrap().to_string();
        let mut out = Map::new();
        for (k, v) in [("messageId", json!(mid)), ("title", json!(format!("Ticket {id}"))), ("text", json!(format!("Ticket {id} needs you ({kind})."))), ("level", json!("urgent")), ("urgent", json!(true))] {
            out.insert(k.into(), v);
        }
        let n = sent(self.chat).len();
        let r = self.tg.send(&out).await;
        assert_eq!(r["ok"], json!(true), "{r}");
        let body = sent(self.chat)[n].clone();
        let tg = body["_id"].as_i64().unwrap();
        (mid, body, tg)
    }

    async fn tap(&self, data: &str, tg: i64, text: &str) -> String {
        self.tap_with(data, tg, text, Value::Null).await
    }

    /// A tap; `markup`: the message's buttons as Telegram sends them back with the tap.
    async fn tap_with(&self, data: &str, tg: i64, text: &str, markup: Value) -> String {
        let u = self.update.fetch_add(1, Ordering::SeqCst);
        // Unique across the tests sharing the fake.
        let cq = format!("cq{}-{u}", self.chat);
        self.tg
            .handle(json!({ "update_id": u, "callback_query": { "id": cq, "from": { "id": self.chat }, "data": data,
                "message": { "message_id": tg, "chat": { "id": self.chat, "type": "private" }, "text": text, "reply_markup": markup } } }))
            .await;
        let calls = api().calls.lock().clone();
        calls.into_iter().find(|(m, b)| m == "answerCallbackQuery" && b["callback_query_id"] == json!(cq)).map(|(_, b)| b["text"].as_str().unwrap_or("").to_string()).expect("the tap is answered")
    }

    async fn reply(&self, text: &str, to: i64) {
        let u = self.update.fetch_add(1, Ordering::SeqCst);
        self.tg
            .handle(json!({ "update_id": u, "message": { "message_id": 5000 + u, "date": 0, "chat": { "id": self.chat, "type": "private" }, "from": { "id": self.chat }, "text": text,
                "reply_to_message": { "message_id": to, "chat": { "id": self.chat, "type": "private" } } } }))
            .await;
    }
}

#[tokio::test]
async fn review_alert_mark_done_then_reopen() {
    let rig = Rig::new(7001);
    rig.ticket("t1", json!({}));
    let (mid, body, tg) = rig.alert("t1", "review").await;
    assert!(datas(&body).contains(&format!("d:{mid}")), "{body}");
    assert!(labels(&body).contains(&buttons::MARK_DONE.to_string()));
    // No cap line on a Review alert.
    assert!(!body["text"].as_str().unwrap().contains("retry"));

    let shown = body["text"].as_str().unwrap().to_string();
    assert_eq!(rig.tap(&format!("d:{mid}"), tg, &shown).await, "Marked done");
    assert_eq!(rig.asked.lock().replays, vec![("PATCH".into(), format!("/api/profiles/{SLUG}/tickets/t1"), json!({ "status": "done" }))]);
    let e = edits(rig.chat).pop().unwrap();
    assert!(e["text"].as_str().unwrap().contains("✓ Marked done"), "{e}");
    assert_eq!(datas(&e), vec![format!("o:{mid}")]);
    assert_eq!(labels(&e), vec![buttons::REOPEN.to_string()]);

    // Reopen: back to Review, and the message offers Mark done again (its earlier line replaced).
    let after = e["text"].as_str().unwrap().to_string();
    assert_eq!(rig.tap(&format!("o:{mid}"), tg, &after).await, "Back in Review");
    assert_eq!(rig.asked.lock().replays.last().unwrap().2, json!({ "status": "review" }));
    let e2 = edits(rig.chat).pop().unwrap();
    let t2 = e2["text"].as_str().unwrap();
    assert!(t2.contains("↩ Back in Review") && !t2.contains("Marked done"), "{t2}");
    assert_eq!(datas(&e2), vec![format!("d:{mid}")]);
    // A second Reopen on a ticket no longer done does nothing.
    assert_eq!(rig.tap(&format!("o:{mid}"), tg, t2).await, "It isn't done any more.");
}

#[tokio::test]
async fn mark_done_refused_while_working_or_off_review() {
    let rig = Rig::new(7002);
    rig.ticket("t1", json!({}));
    let (mid, body, tg) = rig.alert("t1", "review").await;
    let shown = body["text"].as_str().unwrap().to_string();
    rig.board.running.lock().insert("t1".into());
    assert!(rig.tap(&format!("d:{mid}"), tg, &shown).await.starts_with("It is working right now"));
    rig.board.running.lock().clear();
    rig.ticket("t1", json!({ "status": "in_progress" }));
    assert!(rig.tap(&format!("d:{mid}"), tg, &shown).await.starts_with("It isn't in Review"));
    assert!(rig.asked.lock().replays.is_empty());
    // A button from another message (or a made-up id) does nothing.
    assert_eq!(rig.tap("d:m_nothere", tg, &shown).await, "That button no longer works.");
}

#[tokio::test]
async fn failed_alert_retry_sends_into_the_chat_with_the_cap_line() {
    let rig = Rig::new(7003);
    rig.ticket("t1", json!({ "outcome": "failed", "runCapUsd": 2 }));
    let (mid, body, tg) = rig.alert("t1", "failed").await;
    // Retry only: nothing runs, so no Stop.
    assert_eq!(datas(&body).iter().filter(|d| !d.starts_with("g:") && !d.starts_with("n:")).cloned().collect::<Vec<_>>(), vec![format!("r:{mid}")]);
    assert!(body["text"].as_str().unwrap().contains("A retry can spend up to $2.00"), "{body}");

    assert_eq!(rig.tap(&format!("r:{mid}"), tg, body["text"].as_str().unwrap()).await, "Retrying");
    let chats = rig.asked.lock().chats.clone();
    assert_eq!(chats.len(), 1);
    assert_eq!(chats[0].1, buttons::RETRY_FAILED);
    assert_eq!(chats[0].2["tg"], json!(tg));
    assert!(edits(rig.chat).pop().unwrap()["text"].as_str().unwrap().contains("↻ Retried"));
}

#[tokio::test]
async fn cap_hit_retry_continues_with_the_cap_it_stopped_at() {
    let rig = Rig::new(7004);
    rig.ticket("t1", json!({ "outcome": "blocked", "capHit": { "capUsd": 0.5, "at": "2026-12-01T10:00:00.000Z" } }));
    let (mid, body, tg) = rig.alert("t1", "blocked").await;
    assert!(body["text"].as_str().unwrap().contains("Retry continues with up to $0.50 more"), "{body}");
    assert_eq!(rig.tap(&format!("r:{mid}"), tg, "x").await, "Retrying");
    let r = rig.asked.lock().replays.clone();
    assert_eq!(r, vec![("POST".into(), format!("/api/profiles/{SLUG}/tickets/t1/cap-continue"), json!({ "addUsd": 0.5 }))]);
    // Its answer comes back to this alert.
    assert_eq!(rig.asked.lock().patches[0]["telegramReport"]["tg"], json!(tg));
}

#[tokio::test]
async fn stalled_alert_has_retry_and_stop() {
    let rig = Rig::new(7005);
    rig.ticket("t1", json!({ "status": "in_progress", "stalled": { "minutes": 12, "at": "2026-12-01T10:00:00.000Z" } }));
    rig.board.running.lock().insert("t1".into());
    let (mid, body, tg) = rig.alert("t1", "stalled").await;
    let d = datas(&body);
    assert!(d.contains(&format!("r:{mid}")) && d.contains(&format!("s:{mid}")), "{d:?}");
    assert!(labels(&body).contains(&buttons::STOP.to_string()));
    assert_eq!(rig.tap(&format!("s:{mid}"), tg, "x").await, "Stopped");
    assert_eq!(rig.asked.lock().replays[0], ("POST".into(), format!("/api/profiles/{SLUG}/tickets/t1/stall"), json!({ "action": "stop" })));
    // Stop on a ticket that no longer works does nothing.
    rig.board.running.lock().clear();
    assert!(rig.tap(&format!("s:{mid}"), tg, "x").await.starts_with("It isn't working now"));
    assert_eq!(rig.asked.lock().replays.len(), 1);
}

#[tokio::test]
async fn got_it_keeps_the_ticket_buttons() {
    let rig = Rig::new(7006);
    rig.ticket("t1", json!({}));
    let (mid, body, tg) = rig.alert("t1", "review").await;
    rig.tap_with(&format!("g:{mid}"), tg, "x", body["reply_markup"].clone()).await;
    let kept = calls_in(rig.chat).into_iter().rev().find(|(m, _)| m == "editMessageReplyMarkup").unwrap().1;
    assert_eq!(datas(&kept), vec![format!("d:{mid}")]);
}

#[tokio::test]
async fn typed_reply_to_a_failed_alert_goes_at_once_but_review_keeps_confirm() {
    let rig = Rig::new(7007);
    rig.ticket("f1", json!({ "outcome": "failed" }));
    rig.ticket("r1", json!({}));
    let (_, _, ftg) = rig.alert("f1", "failed").await;
    let (_, _, rtg) = rig.alert("r1", "review").await;

    rig.reply("Try the other API", ftg).await;
    let chats = rig.asked.lock().chats.clone();
    assert_eq!(chats.len(), 1, "sent at once");
    assert_eq!((chats[0].0.as_str(), chats[0].1.as_str()), ("f1", "Try the other API"));
    assert!(!sent(rig.chat).iter().any(|b| b["text"].as_str().unwrap_or("").starts_with("Confirm")));

    let n = sent(rig.chat).len();
    rig.reply("looks good", rtg).await;
    assert_eq!(rig.asked.lock().chats.len(), 1, "a Review reply isn't sent without Confirm");
    let card = sent(rig.chat)[n..].iter().find(|b| b["text"].as_str().unwrap_or("").starts_with("Confirm")).cloned().expect("the Confirm card");
    assert!(card["text"].as_str().unwrap().contains("It is in Review"), "{card}");

    // A failed ticket that runs again (retried on the board meanwhile) keeps the Confirm too.
    rig.board.running.lock().insert("f1".into());
    let n = sent(rig.chat).len();
    rig.reply("And this", ftg).await;
    assert_eq!(rig.asked.lock().chats.len(), 1);
    assert!(sent(rig.chat)[n..].iter().any(|b| b["text"].as_str().unwrap_or("").starts_with("Confirm")));
}

#[tokio::test]
async fn front_desk_review_to_done_needs_no_confirm() {
    let rig = Rig::new(7008);
    rig.ticket("r1", json!({}));
    rig.ticket("b1", json!({ "status": "backlog" }));
    let path = |id: &str| format!("/api/profiles/{SLUG}/tickets/{id}");
    let held = |id: &str, body: &Value| text::held_kind("PATCH", &path(id), body).unwrap();
    let done = json!({ "status": "done" });
    // Review to Done: runs at once.
    assert_eq!(rig.tg.desk_done_now(&held("r1", &done), &done).await, Some(None));
    // Every other move, or a move that changes more, keeps the Confirm.
    assert_eq!(rig.tg.desk_done_now(&held("b1", &done), &done).await, None);
    let ready = json!({ "status": "ready" });
    assert_eq!(rig.tg.desk_done_now(&held("r1", &ready), &ready).await, None);
    let more = json!({ "status": "done", "title": "x" });
    assert_eq!(rig.tg.desk_done_now(&held("r1", &more), &more).await, None);
    // Working now: refused with the reason.
    rig.board.running.lock().insert("r1".into());
    let r = rig.tg.desk_done_now(&held("r1", &done), &done).await.unwrap().unwrap();
    assert_eq!(r.0, 409);
    assert!(r.1["error"].as_str().unwrap().starts_with("It is working right now"));
}

#[tokio::test]
async fn an_alert_brings_no_question_form_along() {
    let rig = Rig::new(7101);
    rig.ticket("t1", json!({ "sessionId": "s-form" }));
    let n = sent(rig.chat).len();
    rig.alert("t1", "questions").await;
    // Forms used to follow in the background: give that time, then only the alert itself is in the chat.
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    let after = sent(rig.chat);
    assert_eq!(after.len(), n + 1, "{:?}", &after[n..]);
}
