//! Notification settings (`src/helper/notify.ts` `readNotifySettings`, `normalizeSettings`, `writeNotifySettings`):
//! `<root>/notify.json`, owner-only. Rust is its only writer. A `telegram` part saved by an older ckanban (Telegram was
//! removed) is read past, never used, and kept on disk as it was when the settings are saved again.

use std::path::Path;

use ckanban_core::datafile;
use serde_json::{Value, json};

use crate::runs::js::trim;

pub const NOTIFY_KINDS: [&str; 10] = ["stalled", "questions", "proposal", "review", "failed", "limit", "blocked", "huddle", "reply", "message"];
/// The built-in channels in fallback order (`new Channels([mac, webhook, push])`).
pub const CHANNEL_NAMES: [&str; 3] = ["mac", "webhook", "push"];

pub fn default_notify() -> Value {
    json!({
        "webhookUrl": "", "format": "auto", "mac": true,
        "kinds": { "stalled": true, "questions": true, "proposal": true, "review": true, "failed": true, "limit": true, "blocked": true, "huddle": true, "reply": false, "message": true },
        "helper": true, "push": true, "webhookOn": true,
    })
}

/// `normalizeSettings(raw, DEFAULT_NOTIFY, true)`: Err on a webhook URL that isn't http(s).
pub fn normalize_from_file(raw: &Value) -> Result<Value, String> {
    normalize(raw, &default_notify())
}

/// `normalizeSettings(raw, base)`: a partial update merged into `base`. Err on a webhook URL that isn't http(s). Keys
/// it doesn't know (an old `telegram` part) are left out.
pub fn normalize(raw: &Value, base: &Value) -> Result<Value, String> {
    let mut out = base.clone();
    let Some(r) = raw.as_object() else { return Ok(out) };
    let o = out.as_object_mut().expect("object");
    if let Some(Value::String(u)) = r.get("webhookUrl") {
        let u = trim(u).to_string();
        if !u.is_empty() {
            let parsed = url::Url::parse(&u).map_err(|_| "webhook URL is not a valid URL".to_string())?;
            if parsed.scheme() != "https" && parsed.scheme() != "http" {
                return Err("webhook URL must start with https:// or http://".into());
            }
        }
        o.insert("webhookUrl".into(), u.into());
    }
    if let Some(f @ ("auto" | "ntfy" | "json")) = r.get("format").and_then(Value::as_str) {
        o.insert("format".into(), f.into());
    }
    for k in ["mac", "helper", "push", "webhookOn", "sendFromAlerts", "hidePhoneText"] {
        if let Some(b) = r.get(k).and_then(Value::as_bool) {
            o.insert(k.into(), b.into());
        }
    }
    if let Some(kinds) = r.get("kinds").filter(|k| k.is_object() || k.is_array()) {
        let ko = o.get_mut("kinds").and_then(Value::as_object_mut).expect("kinds");
        for k in NOTIFY_KINDS {
            if let Some(b) = kinds.get(k).and_then(Value::as_bool) {
                ko.insert(k.into(), b.into());
            }
        }
    }
    Ok(out)
}

/// `isNtfy`: the format says so, or (auto) the address's host has "ntfy" in it.
pub fn is_ntfy(s: &Value) -> bool {
    match s.get("format").and_then(Value::as_str) {
        Some("auto") | None => s.get("webhookUrl").and_then(Value::as_str).and_then(|u| url::Url::parse(u).ok()).is_some_and(|u| u.host_str().is_some_and(|h| h.contains("ntfy"))),
        Some(f) => f == "ntfy",
    }
}

/// `readNotifySettings`: defaults for anything missing or invalid.
pub fn read_notify(root: &Path) -> Value {
    match std::fs::read_to_string(root.join("notify.json")).ok().and_then(|t| crate::runs::js::parse(&t)) {
        Some(v) => normalize_from_file(&v).unwrap_or_else(|_| default_notify()),
        None => default_notify(),
    }
}

/// `writeNotifySettings` (pretty, fixed `.tmp`, 0600). A `telegram` part an older ckanban saved in the file is kept
/// as it was (unused): the user's saved data is never deleted.
pub fn write_notify(root: &Path, s: &Value) -> std::io::Result<()> {
    let file = root.join("notify.json");
    let old = std::fs::read_to_string(&file).ok().and_then(|t| crate::runs::js::parse(&t)).and_then(|v| v.get("telegram").cloned());
    let mut s = s.clone();
    if let (Some(old), Some(o)) = (old, s.as_object_mut()) {
        o.insert("telegram".into(), old);
    }
    let _ = std::fs::remove_file(root.join("notify.json.tmp"));
    datafile::write_json(&file, &s, datafile::formats::NOTIFY)
}

fn b(s: &Value, k: &str) -> bool {
    s.get(k).and_then(Value::as_bool).unwrap_or(false)
}

/// The helper is on (`settings.helper`).
pub fn helper_on(s: &Value) -> bool {
    b(s, "helper")
}

pub fn kind_on(s: &Value, kind: &str) -> bool {
    s.get("kinds").and_then(|k| k.get(kind)).and_then(Value::as_bool).unwrap_or(false)
}

/// A channel is on and set up (`Channel.enabled`). Phone push counts as there: the satellite always has its push service.
pub fn channel_enabled(s: &Value, name: &str) -> bool {
    match name {
        "mac" => b(s, "mac"),
        "push" => b(s, "push"),
        "webhook" => s.get("webhookUrl").and_then(Value::as_str).is_some_and(|u| !u.is_empty()) && b(s, "webhookOn"),
        _ => false,
    }
}

/// A phone's alert about a message carries Send. Off unless the file says so: on some phones it may work while
/// the phone is locked, which is the user's choice.
pub fn send_from_alerts(s: &Value) -> bool {
    b(s, "sendFromAlerts")
}

/// Phone push says only that something needs the user (`channels::hide`). Off unless the file says so.
pub fn hide_phone_text(s: &Value) -> bool {
    b(s, "hidePhoneText")
}

/// Channels that are on, in order.
pub fn enabled(s: &Value) -> Vec<String> {
    CHANNEL_NAMES.iter().filter(|c| channel_enabled(s, c)).map(|c| c.to_string()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_file_with_an_old_telegram_part_still_loads_and_telegram_is_never_a_channel() {
        let d = tempfile::tempdir().unwrap();
        let tg = json!({ "on": true, "token": "123456789:AAHfakeFAKEfakeFAKEfakeFAKEfake_1234", "chatId": 5, "chatName": "Leo", "frontDesk": "b", "deskCapUsd": 2 });
        std::fs::write(d.path().join("notify.json"), json!({ "webhookUrl": "https://ntfy.sh/abc", "push": false, "telegram": tg }).to_string()).unwrap();
        let s = read_notify(d.path());
        assert_eq!((s["webhookUrl"].as_str(), s["push"].as_bool(), s.get("telegram")), (Some("https://ntfy.sh/abc"), Some(false), None));
        assert_eq!(enabled(&s), ["mac", "webhook"]);
        assert!(!channel_enabled(&s, "telegram"));
        write_notify(d.path(), &s).unwrap();
        let back: Value = serde_json::from_str(&std::fs::read_to_string(d.path().join("notify.json")).unwrap()).unwrap();
        assert_eq!(back["telegram"], tg);
    }
}
