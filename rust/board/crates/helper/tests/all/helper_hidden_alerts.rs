//! "Hide the text in phone alerts" (`hidePhoneText`): what the push service really gets, decrypted, for every kind of
//! alert the board makes. The alerts come from the real helper; the real channels then send them to a fake push service.

use std::sync::Arc;

use aws_lc_rs::agreement::{ECDH_P256, PrivateKey};
use aws_lc_rs::encoding::{AsBigEndian, EcPrivateKeyBin};
use ckanban_board_helper::helper::channels::{Banner, Channels, payload_of};
use ckanban_board_helper::helper::notify::Notify;
use ckanban_board_helper::helper::push::{Http, PushService};
use ckanban_board_helper::helper::send_alerts::WentOut;
use ckanban_board_helper::helper::waits::{NewWait, rs, send_identity};
use ckanban_board_helper::helper::webpush::{b64url, decrypt_payload};
use ckanban_board_helper::runs::js;
use ckanban_board_helper::runs::side_call::SideCallResult;
use futures_util::future::BoxFuture;
use parking_lot::Mutex;
use serde_json::{Value, json};

use super::helper_urgent_message::{MIN, Rig, START};

type Posts = Arc<Mutex<Vec<(String, Vec<u8>)>>>;

struct FakePush(Posts);
impl Http for FakePush {
    fn post(&self, url: String, _: Vec<(String, String)>, body: Vec<u8>) -> BoxFuture<'static, Result<(u16, String), String>> {
        self.0.lock().push((url, body));
        Box::pin(async { Ok((201, "Created".into())) })
    }
}

const PHONE: &str = "https://push.example/phone";
const MAC: &str = "https://push.example/mac";
const NTFY: &str = "https://ntfy.sh/abc";

/// The real channels with a phone, this Mac's browser and ntfy.
struct Out {
    channels: Arc<Channels>,
    posts: Posts,
    phone: (String, String),
    mac: (String, String),
    phone_id: String,
    mac_id: String,
}

fn browser(endpoint: &str) -> (Value, (String, String)) {
    let k = PrivateKey::generate(&ECDH_P256).unwrap();
    let public = b64url(k.compute_public_key().unwrap().as_ref());
    let private: EcPrivateKeyBin<'static> = k.as_be_bytes().unwrap();
    let auth = b64url(&[7u8; 16]);
    (json!({ "endpoint": endpoint, "keys": { "p256dh": public, "auth": auth } }), (b64url(private.as_ref()), auth))
}

impl Out {
    fn new(dir: &std::path::Path, settings: Value) -> Out {
        std::fs::write(dir.join("notify.json"), settings.to_string()).unwrap();
        let posts: Posts = Arc::default();
        let http: Arc<dyn Http> = Arc::new(FakePush(posts.clone()));
        let now: Arc<dyn Fn() -> f64 + Send + Sync> = Arc::new(|| 1_700_000_000_000.0);
        let push = PushService::new(dir, http.clone(), now.clone());
        let ((phone_sub, phone), (mac_sub, mac)) = (browser(PHONE), browser(MAC));
        let id = |v: Value| v["id"].as_str().unwrap().to_string();
        let phone_id = id(push.subscribe(&phone_sub, Some(&json!("Phone")), false, None).unwrap());
        let mac_id = id(push.subscribe(&mac_sub, Some(&json!("Mac")), true, None).unwrap());
        let banner: Banner = Arc::new(|_: &str, _: &str| {});
        let channels = Channels::new(dir, push, http, banner, Arc::new(|| "http://localhost:4000".to_string()), now);
        Out { channels, posts, phone, mac, phone_id, mac_id }
    }

    /// Sends it everywhere: what the phone and the Mac's browser read, and ntfy's body.
    async fn send(&self, out: &Value) -> (Value, Value, String) {
        self.channels.send_to(out.as_object().unwrap().clone(), ["mac", "push", "webhook"].map(String::from).to_vec()).await;
        let got = std::mem::take(&mut *self.posts.lock());
        let one = |url: &str| got.iter().find(|p| p.0 == url).unwrap_or_else(|| panic!("nothing sent to {url}")).1.clone();
        (read(&one(PHONE), &self.phone), read(&one(MAC), &self.mac), String::from_utf8(one(NTFY)).unwrap())
    }
}

fn read(body: &[u8], keys: &(String, String)) -> Value {
    serde_json::from_slice(&decrypt_payload(body, &keys.0, &keys.1).unwrap()).unwrap()
}

fn settings(hide: Option<bool>) -> Value {
    let mut s = json!({ "mac": true, "push": true, "sendFromAlerts": true, "webhookUrl": NTFY, "webhookOn": true });
    if let Some(h) = hide {
        s["hidePhoneText"] = h.into();
    }
    s
}

fn wait(ticket: &str, kind: &str, identity: &str, question: &str, label: &str) -> NewWait {
    NewWait { board: "p".into(), ticket_id: ticket.into(), kind: kind.into(), identity: identity.into(), question: question.into(), label: label.into(), since: START.into(), urgent: false, why: None }
}

/// (what it is, the message as the helper hands it to the channels), for every kind. `test`: a word of the calling test,
/// so two tests at once don't share a data folder.
async fn every_kind(test: &str) -> Vec<(String, Value)> {
    let mut all = Vec::new();
    let mut take = |name: &str, rig: &Rig| {
        let new: Vec<Value> = rig.log.lock().drain(..).filter(|s| s.out["title"].is_string()).map(|s| s.out).collect();
        assert!(!new.is_empty(), "no alert for {name}");
        all.extend(new.into_iter().map(|o| (name.to_string(), o)));
    };
    // Helper off: one alert per wait.
    let rig = Rig::new(&format!("hide-direct-{test}"), false, None);
    for kind in ["questions", "review", "failed", "blocked", "huddle"] {
        rig.h.core.route(wait("t2", kind, kind, "Granite or oak?", "Answer: Granite or oak?")).await;
        take(kind, &rig);
    }
    // Helper on: messages waiting for Send, "Sent to X", urgent and its reminder, practice, a summary.
    let rig = Rig::new(&format!("hide-helper-{test}"), true, None);
    rig.h.core.route(wait("t3", "questions", &send_identity("m_1:2,m_2:2"), "q", "Send 2 messages?")).await;
    take("send", &rig);
    let card = json!({ "id": "m_1", "to": "Mei Ling", "where": "WhatsApp", "text": "The 12th works.", "sentAt": START });
    rig.h.core.tell_sent(WentOut { board: "p".into(), ticket: "t3".into(), card: card.as_object().unwrap().clone() }).await;
    take("sent", &rig);
    rig.say("Granite or oak?", true).await.unwrap();
    take("urgent", &rig);
    rig.advance(5 * MIN);
    rig.tick().await;
    take("reminder", &rig);
    rig.h.runner.practice().await.unwrap();
    take("practice", &rig);
    let rig = Rig::new(&format!("hide-summary-{test}"), true, None);
    let key = rs(&rig.h.core.route(wait("t2", "review", "review", "Granite or oak?", "Review")).await, "key").to_string();
    rig.replies.lock().push(SideCallResult::Ok {
        text: js::stringify(&json!({ "sends": [{ "level": "summary", "oneLine": "Kitchen quote waits: Granite or oak?", "why": "", "itemKeys": [key], "escalation": [] }], "nextWakeIn": 30, "notes": "", "log": "" })),
        cost_usd: 0.01,
        model: "claude-sonnet".into(),
        by: None,
    });
    rig.h.runner.wake().await;
    take("summary", &rig);
    all
}

/// Ticket titles, questions and answers, message texts, recipients, files and the board's name.
const SECRET: [&str; 10] = ["Kitchen", "Cabinet", "cabinet", "Granite", "12th", "long ", "Mei", "Ah Seng", "WhatsApp", "Product"];

#[tokio::test]
async fn hidden_alerts_of_every_kind_say_only_that_something_needs_you() {
    let dir = tempfile::tempdir().unwrap();
    let out = Out::new(dir.path(), settings(Some(true)));
    let all = every_kind("on").await;
    let mut leaky = 0;
    for (kind, m) in &all {
        let before = payload_of(m.as_object().unwrap());
        leaky += usize::from(SECRET.iter().any(|w| before.to_string().contains(w)));
        let (phone, mac, ntfy) = out.send(m).await;
        let raw = phone.to_string();
        for word in SECRET {
            assert!(!raw.contains(word), "{kind}: {word} in {raw}");
        }
        let urgent = ["urgent", "reminder", "practice"].contains(&kind.as_str());
        assert_eq!(phone["title"], json!(if urgent { "Urgent: something needs you" } else { "Something needs you" }), "{kind}");
        assert_eq!(phone["body"], json!("Tap to open it on the board."), "{kind}");
        assert!(phone.as_object().unwrap().keys().all(|k| ["title", "body", "url", "tag", "messageId"].contains(&k.as_str())), "{kind}: {raw}");
        // The tap and the grouping stay; a message waiting for Send opens its card, as sw.js does from its `send` part.
        assert_eq!(phone["tag"], before["tag"], "{kind}");
        assert_eq!(phone.get("messageId"), before.get("messageId").filter(|v| !v.is_null()), "{kind}");
        match before.get("send") {
            Some(s) => assert_eq!(phone["url"], json!(format!("http://localhost:4000/#/p/t3?read={}&card={}", before["messageId"].as_str().unwrap(), s["id"].as_str().unwrap()))),
            None => assert_eq!(phone["url"], before["url"], "{kind}"),
        }
        // This Mac and ntfy keep their text.
        assert_eq!(mac, before, "{kind}");
        assert!(ntfy.contains(m["text"].as_str().unwrap().trim()), "{kind}: {ntfy}");
    }
    assert!(all.iter().any(|(k, m)| k == "send" && m["send"].is_object()));
    assert!(leaky >= 10, "the alerts used here do hold text to hide: {leaky} of {}", all.len());
}

#[tokio::test]
async fn with_the_switch_off_or_never_saved_phones_get_what_they_got_before() {
    let all = every_kind("off").await;
    for hide in [None, Some(false)] {
        let dir = tempfile::tempdir().unwrap();
        let out = Out::new(dir.path(), settings(hide));
        for (kind, m) in &all {
            assert_eq!(out.send(m).await.0, payload_of(m.as_object().unwrap()), "{kind}, {hide:?}");
        }
    }
}

#[tokio::test]
async fn both_test_buttons_hide_the_text_on_phones_and_keep_it_on_this_mac() {
    let rig = Rig::new("hide-tests", true, None);
    let out = Out::new(&rig.dir, settings(None));
    let n = Notify::new(rig.h.core.clone(), out.channels.clone());
    // Saved like every other switch, beside the Send choice, which stays as it was.
    let v = n.update(&json!({ "hidePhoneText": true }), true).await.unwrap();
    assert_eq!((&v["hidePhoneText"], &v["sendFromAlerts"]), (&json!(true), &json!(true)));

    let hidden = json!({ "title": "Something needs you", "body": "Tap to open it on the board.", "url": "http://localhost:4000/#/p", "tag": "ckanban" });
    assert_eq!(n.test_device(&out.phone_id, None).await["ok"], json!(true));
    assert_eq!(read(&out.posts.lock().pop().unwrap().1, &out.phone), hidden);
    assert_eq!(n.test_device(&out.mac_id, None).await["ok"], json!(true));
    let mac = read(&out.posts.lock().pop().unwrap().1, &out.mac);
    assert_eq!((&mac["title"], &mac["body"]), (&json!("Test notification"), &json!("ckanban · Product")));

    // "Send test message" goes through the helper to the same channels.
    n.test(None, true).await;
    let test = rig.log.lock().pop().unwrap().out;
    let (phone, mac, _) = out.send(&test).await;
    assert_eq!((&phone["title"], &phone["body"]), (&hidden["title"], &hidden["body"]));
    assert_eq!(mac["title"], json!("Test notification"));
}
