//! A page in a board browser never opens the mail app.
//!
//! Chrome hands a `mailto:` link to the Mac's mail app at once, without asking and also from a hidden tab, a frame or a
//! redirect; nothing on the debugging port can stop that. (Every other app's link asks in a window first, which a hidden
//! browser never shows.) What stops it is Chrome's own list of blocked addresses, a setting in the profile: the page then
//! gets Chrome's "blocked" page, which the browser inside the app leaves again (`web_tab/session.rs`).
//! Written before a start, while no Chrome has the profile open. A Chrome that already runs gets it at its next start.

use std::path::Path;

use ckanban_core::datafile::{Replace, read_json, write_text};
use serde_json::{Value, json};

const MAIL: &str = "mailto:*";

/// Whether the setting is there now. Settings that can't be read are left as they are. Blocking.
pub fn block(folder: &Path) -> bool {
    let dir = folder.join("Default");
    let file = dir.join("Preferences");
    let mut all = match read_json(&file) {
        Ok(Some(v)) if v.is_object() => v,
        // A new profile: Chrome adds the rest.
        Ok(None) if !file.exists() => json!({}),
        _ => return false,
    };
    let policy = &mut all["policy"];
    if !policy.is_object() {
        *policy = json!({});
    }
    let list = &mut policy["url_blocklist"];
    if list.as_array().is_some_and(|l| l.iter().any(|x| x == MAIL)) {
        return true;
    }
    match list {
        Value::Array(l) => l.push(json!(MAIL)),
        _ => *list = json!([MAIL]),
    }
    std::fs::create_dir_all(&dir).is_ok() && write_text(&file, all.to_string().as_bytes(), Replace::Atomic, true).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_setting_is_added_once_and_the_others_stay() {
        let d = tempfile::tempdir().unwrap();
        let file = d.path().join("Default/Preferences");
        assert!(block(d.path()));
        assert_eq!(std::fs::read_to_string(&file).unwrap(), r#"{"policy":{"url_blocklist":["mailto:*"]}}"#);
        std::fs::write(&file, r#"{"a":{"b":1.25},"policy":{"url_blocklist":["x.example"]}}"#).unwrap();
        assert!(block(d.path()) && block(d.path()));
        assert_eq!(std::fs::read_to_string(&file).unwrap(), r#"{"a":{"b":1.25},"policy":{"url_blocklist":["x.example","mailto:*"]}}"#);
        for bad in ["{half", "[]"] {
            std::fs::write(&file, bad).unwrap();
            assert!(!block(d.path()));
            assert_eq!(std::fs::read_to_string(&file).unwrap(), bad);
        }
    }
}
