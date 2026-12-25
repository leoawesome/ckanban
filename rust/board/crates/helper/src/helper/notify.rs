//! Notification settings and the test sends in Rust (P1b, from `src/helper/notify.ts` `Notifier.state`, `update`,
//! `test`, `testDevice`). Rust owns notify.json and push.json.

use ckanban_core::host::MACHINE;
use std::sync::Arc;

use base64::Engine;
use serde_json::{Map, Value, json};

use super::channels::{Channels, hide, push_payload};
use super::core::{HelperCore, OutBody};
use super::messages::NewMessage;
use super::notify_settings::{helper_on, hide_phone_text, is_ntfy, normalize, read_notify, write_notify};
use super::push::SendTo;
use crate::runs::js::truthy;

/// Shown with the ntfy topic box.
pub const NTFY_WARNING: &str = "Anyone who knows the topic name can read these messages. Use a long random name like the suggested one and don't share it.";
/// Focus mode on the phone, in plain words.
pub const FOCUS_HINT: &str = "Focus mode on your phone can hold notifications back. ntfy can get through Focus if you allow the ntfy app in that Focus. Phone push from the board can't get through Focus.";
/// The status line until a phone channel works.
pub const MAC_ONLY_LINE: &str = if ckanban_core::host::MAC { "I can only reach you on this Mac" } else { "I can only reach you on this computer" };
/// The test button's text.
const TEST_TEXT: &str = "Test notification from ckanban: if you can read this, this channel works.";

pub type Answer = Result<Value, (u16, String)>;

pub struct Notify {
    pub core: Arc<HelperCore>,
    pub channels: Arc<Channels>,
    /// A random ntfy topic address to offer (the same for this start).
    ntfy_topic: String,
}

fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v.get(k).and_then(Value::as_str).unwrap_or("")
}

fn b(v: &Value, k: &str) -> bool {
    v.get(k).and_then(Value::as_bool).unwrap_or(false)
}

/// `firstError`: the first error worth showing (not the Mac banner, not "no phone turned push on").
pub fn first_error(results: &[Value]) -> Value {
    results
        .iter()
        .find(|r| s(r, "channel") != "mac" && !truthy(r.get("empty")) && truthy(r.get("error")))
        .and_then(|r| r.get("error").cloned())
        .unwrap_or(Value::Null)
}

impl Notify {
    pub fn new(core: Arc<HelperCore>, channels: Arc<Channels>) -> Arc<Self> {
        let mut raw = [0u8; 12];
        let _ = getrandom::fill(&mut raw);
        let topic = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(raw).replace(['-', '_'], "x");
        Arc::new(Notify { core, channels, ntfy_topic: format!("https://ntfy.sh/ckanban-{topic}") })
    }

    fn base_url(&self) -> String {
        self.core.board.base_url()
    }

    /// The settings API's view (`state()` plus `local`): each channel's state, the hints.
    pub async fn state(&self, local: bool) -> Value {
        let settings = read_notify(&self.core.root);
        let push = self.channels.push.clone();
        let (mac_browser, phones) = tokio::task::spawn_blocking(move || (push.has_this_mac(), push.phone_count())).await.unwrap_or((false, 0));
        let url = s(&settings, "webhookUrl");
        let ntfy = is_ntfy(&settings);
        let channels = vec![
            json!({ "name": "mac", "label": format!("This {MACHINE}"), "on": b(&settings, "mac"), "ready": true,
                "detail": if mac_browser { format!("Notifications in this {MACHINE}'s browser; a click opens the message.") } else if ckanban_core::host::MAC { "A Mac banner that says: See Inbox on the board.".to_string() } else { "A desktop notification that says: See Inbox on the board.".to_string() } }),
            json!({ "name": "push", "label": "Phone push", "on": b(&settings, "push"), "ready": phones > 0,
                "detail": match phones {
                    0 => "No phone has notifications turned on yet (needs phone access).".to_string(),
                    1 => "1 phone or browser get notifications; a tap opens the message.".to_string(),
                    n => format!("{n} phones or browsers get notifications; a tap opens the message."),
                } }),
            json!({ "name": "webhook", "label": if ntfy || url.is_empty() { "ntfy" } else { "Web address (JSON)" }, "on": b(&settings, "webhookOn"), "ready": !url.is_empty(),
                "detail": if url.is_empty() { "Not set up: add an ntfy topic address." } else if ntfy { "The ntfy app shows the full message; urgent ones at top priority." } else { "The board posts each message to this address." } }),
        ];
        let phone_ready = channels.iter().any(|c| s(c, "name") != "mac" && b(c, "on") && b(c, "ready"));
        let last = self.channels.last();
        let mut out: Map<String, Value> = settings.as_object().cloned().unwrap_or_default();
        out.insert("channels".into(), Value::Array(channels));
        out.insert("phoneReady".into(), phone_ready.into());
        out.insert("reachLine".into(), if phone_ready { Value::Null } else { MAC_ONLY_LINE.into() });
        out.insert("ntfyTopicSuggestion".into(), self.ntfy_topic.clone().into());
        out.insert("ntfyWarning".into(), NTFY_WARNING.into());
        out.insert("focusHint".into(), FOCUS_HINT.into());
        out.insert("lastSentAt".into(), last.sent_at.into());
        out.insert("lastError".into(), last.error.into());
        out.insert("macBrowser".into(), mac_browser.into());
        out.insert("local".into(), local.into());
        Value::Object(out)
    }

    /// Saves a settings change (`update`).
    pub async fn update(&self, patch: &Value, local: bool) -> Answer {
        let (before, next) = {
            let _g = self.core.notify_write.lock();
            let before = read_notify(&self.core.root);
            let next = normalize(patch, &before).map_err(|e| (400, e))?;
            write_notify(&self.core.root, &next).map_err(|e| (503, format!("The settings couldn't be saved: {e}")))?;
            (before, next)
        };
        if helper_on(&before) != helper_on(&next) {
            let (core, on) = (self.core.clone(), helper_on(&next));
            tokio::spawn(async move { core.switched(on).await });
        }
        Ok(self.state(local).await)
    }

    /// The sample message (`testMessage`): the board asked for, or the first one.
    fn test_message(&self, slug: Option<&str>) -> Value {
        let p = match slug {
            Some(s) => self.core.board.has_profile(s).then(|| (s.to_string(), self.core.board.board_name(s))),
            None => self.core.board.profiles().into_iter().next(),
        };
        let url = match &p {
            Some((slug, _)) => self.core.link(slug, None),
            None => format!("{}/", self.base_url()),
        };
        json!({
            "board": p.as_ref().map(|x| x.0.clone()).unwrap_or_default(), "boardName": p.as_ref().map(|x| x.1.clone()).unwrap_or_else(|| "ckanban".into()),
            "ticketId": "", "title": "Test notification", "kind": "review", "label": "ckanban", "url": url,
        })
    }

    /// The "Send test notification" button: a sample message through every channel that is on (the board is on
    /// screen there, so the visible skip doesn't apply), stored as a "test" message.
    pub async fn test(&self, slug: Option<&str>, local: bool) -> Value {
        let settings = read_notify(&self.core.root);
        let m = self.test_message(slug);
        let (title, label, board_name) = (s(&m, "title").to_string(), s(&m, "label").to_string(), s(&m, "boardName").to_string());
        let nm = NewMessage::new("test", format!("{label}: {title}"), format!("{title} ({board_name})\n\n{TEST_TEXT}"));
        let out = OutBody::new("test", &title, &label, TEST_TEXT, Some(s(&m, "url").to_string())).with("notify", m.clone()).with("everyDevice", true);
        let (_, results) = self.core.send(nm, out, None).await;
        let error = first_error(&results);
        let push = self.channels.push.clone();
        let devices = tokio::task::spawn_blocking(move || push.devices().len()).await.unwrap_or(0);
        json!({
            "ok": error.is_null(), "error": error, "webhook": !s(&settings, "webhookUrl").is_empty(), "devices": devices, "channels": results,
            "state": self.state(local).await,
        })
    }

    /// A device's own "Send test": that device only, with the text hidden where its alerts hide it.
    pub async fn test_device(&self, id: &str, slug: Option<&str>) -> Value {
        let mut payload = Value::Object(push_payload(&self.test_message(slug)));
        if hide_phone_text(&read_notify(&self.core.root)) && !self.channels.push.is_this_mac(id) {
            payload = hide(&payload, false);
        }
        let r = self.channels.push.send(&payload, &SendTo { only: Some(id.to_string()), ..Default::default() }).await;
        let error = r.error.or_else(|| {
            if r.removed > 0 {
                Some("this device no longer accepts notifications: turn them on again".into())
            } else if r.sent > 0 {
                None
            } else {
                Some("device not found".into())
            }
        });
        json!({ "ok": error.is_none(), "error": error })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::helper::board::HelperBoard;
    use crate::helper::channels::Banner;
    use crate::helper::push::{Http, PushService};
    use futures_util::future::BoxFuture;
    use crate::index::store::BoardList;
    use crate::index::ticket::Tk;
    use parking_lot::Mutex;
    use std::collections::HashSet;

    struct Board;
    impl HelperBoard for Board {
        fn ticket(&self, _: &str, _: &str) -> Option<Arc<Tk>> {
            None
        }
        fn list(&self, slug: &str) -> Arc<BoardList> {
            Arc::new(BoardList::new(slug, vec![], 0))
        }
        fn profiles(&self) -> Vec<(String, String)> {
            vec![("b".into(), "Board".into())]
        }
        fn has_profile(&self, slug: &str) -> bool {
            slug == "b"
        }
        fn board_name(&self, _: &str) -> String {
            "Board".into()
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

    type Posts = Arc<Mutex<Vec<(String, Vec<(String, String)>, String)>>>;

    /// The web address and push services: every request; never the real network.
    struct Fake(Posts);
    impl Http for Fake {
        fn post(&self, url: String, headers: Vec<(String, String)>, body: Vec<u8>) -> BoxFuture<'static, Result<(u16, String), String>> {
            self.0.lock().push((url, headers, String::from_utf8_lossy(&body).into_owned()));
            Box::pin(async { Ok((200, "OK".into())) })
        }
    }

    type Lines = Arc<Mutex<Vec<String>>>;

    fn notify(dir: &std::path::Path) -> (Arc<Notify>, Posts, Lines) {
        let now: Arc<dyn Fn() -> f64 + Send + Sync> = Arc::new(|| 1_700_000_000_000.0);
        let posts = Arc::new(Mutex::new(Vec::new()));
        let http: Arc<dyn Http> = Arc::new(Fake(posts.clone()));
        let push = PushService::new(dir, http.clone(), now.clone());
        let banners = Arc::new(Mutex::new(Vec::new()));
        let b2 = banners.clone();
        let banner: Banner = Arc::new(move |t: &str, b: &str| b2.lock().push(format!("{t} | {b}")));
        let channels = Channels::new(dir, push, http, banner, Arc::new(|| "http://localhost:4000".to_string()), now.clone());
        let core = HelperCore::new(dir, Arc::new(Board), Arc::new(channels.clone()), now, None, None);
        (Notify::new(core, channels), posts, banners)
    }

    #[tokio::test]
    async fn settings_changes_follow_bun_s_rules() {
        let dir = tempfile::tempdir().unwrap();
        let (n, _, _) = notify(dir.path());
        let v = n.state(true).await;
        assert_eq!(v["reachLine"], MAC_ONLY_LINE);
        assert!(v.get("telegram").is_none());
        let names: Vec<&str> = v["channels"].as_array().unwrap().iter().map(|c| c["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["mac", "push", "webhook"]);
        assert_eq!(v["channels"][1]["detail"], "No phone has notifications turned on yet (needs phone access).");
        assert!(v["ntfyTopicSuggestion"].as_str().unwrap().starts_with("https://ntfy.sh/ckanban-"));
        assert_eq!(v["local"], true);
        assert_eq!(n.update(&json!({ "webhookUrl": "ftp://x" }), true).await.unwrap_err(), (400, "webhook URL must start with https:// or http://".to_string()));
        assert!(!dir.path().join("notify.json").exists());
        // An old Settings page that still sends Telegram fields: they are ignored, the rest is saved.
        let tok = "123456789:AAHfakeFAKEfakeFAKEfakeFAKEfake_1234";
        let v = n.update(&json!({ "webhookUrl": "https://ntfy.sh/abc", "telegram": { "token": tok, "on": true } }), false).await.unwrap();
        assert_eq!((v["webhookUrl"].as_str(), v["channels"][2]["label"].as_str()), (Some("https://ntfy.sh/abc"), Some("ntfy")));
        assert!(v.get("telegram").is_none());
        assert!(!std::fs::read_to_string(dir.path().join("notify.json")).unwrap().contains(tok));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(dir.path().join("notify.json")).unwrap().permissions().mode() & 0o777, 0o600);
        }
    }

    #[tokio::test]
    async fn settings_saved_with_telegram_still_load_and_keep_the_old_part_on_disk() {
        let dir = tempfile::tempdir().unwrap();
        let tg = json!({ "on": true, "token": "123456789:AAHfakeFAKEfakeFAKEfakeFAKEfake_1234", "chatId": 5, "chatName": "Leo", "pairedAt": "2026-01-01T00:00:00.000Z", "askTyped": true, "takeMessages": true, "lockedAt": null, "frontDesk": "b", "briefedAt": null, "deskCapUsd": 2 });
        std::fs::write(dir.path().join("notify.json"), json!({ "webhookUrl": "https://ntfy.sh/abc", "mac": false, "telegram": tg }).to_string()).unwrap();
        std::fs::write(dir.path().join("telegram-links.json"), "{\"bot\":\"1\",\"items\":[]}\n").unwrap();
        std::fs::write(dir.path().join("telegram-frontdesk.json"), "{}\n").unwrap();
        let (n, _, _) = notify(dir.path());
        let v = n.state(true).await;
        assert_eq!((v["webhookUrl"].as_str(), v["mac"].as_bool()), (Some("https://ntfy.sh/abc"), Some(false)));
        assert!(v.get("telegram").is_none());
        assert_eq!(super::super::notify_settings::enabled(&read_notify(dir.path())), ["webhook", "push"]);
        // A save keeps the old Telegram part as it was, and the other Telegram files stay.
        n.update(&json!({ "mac": true }), true).await.unwrap();
        let file: Value = serde_json::from_str(&std::fs::read_to_string(dir.path().join("notify.json")).unwrap()).unwrap();
        assert_eq!((file["mac"].as_bool(), &file["telegram"]), (Some(true), &tg));
        assert!(dir.path().join("telegram-links.json").exists() && dir.path().join("telegram-frontdesk.json").exists());
    }

    #[tokio::test]
    async fn the_test_send_goes_to_the_banner_and_the_web_address_and_is_stored() {
        let dir = tempfile::tempdir().unwrap();
        let (n, posts, banners) = notify(dir.path());
        n.update(&json!({ "webhookUrl": "http://127.0.0.1:9/hook", "format": "json", "push": false }), true).await.unwrap();
        let r = n.test(None, true).await;
        assert_eq!((r["ok"].as_bool(), r["webhook"].as_bool(), r["devices"].as_u64()), (Some(true), Some(true), Some(0)));
        assert_eq!(*banners.lock(), ["ckanban: Test notification | Board · See Inbox on the board"]);
        // The settings say what the banner says.
        assert!(r["state"]["channels"][0]["detail"].as_str().unwrap().ends_with("that says: See Inbox on the board."));
        let p = posts.lock()[0].clone();
        assert_eq!(p.2, r#"{"board":"b","boardName":"Board","ticketId":"","title":"Test notification","kind":"review","label":"ckanban","url":"http://localhost:4000/#/b"}"#);
        assert!(r["state"]["lastSentAt"].is_string());
        let stored = n.core.lock().messages.list_newest(true);
        assert_eq!(stored.len(), 1);
        assert_eq!(n.test_device("nope", None).await, json!({ "ok": false, "error": "device not found" }));
    }
}
