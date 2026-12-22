//! A ticket made from a link alone (New ticket with only a web address): `fromLink: { url, title }`.
//! - `url`: the link the teammate reads first; the description holds it too.
//! - `title`: the name the board or the teammate last gave the ticket, first a temporary one ("Slack link"). A ticket
//!   whose title no longer matches it was renamed by the user, and that name stays.
//! - `renamedAt`: when the user last gave it a name.
//! - `said`: the user wrote more than the link in the description, so the teammate may start the work on those words.
//!   Without it only a message the user typed or tapped lets the ticket's own run start the work (`start_refusal`).

use serde_json::{Map, Value, json};

/// The ticket field.
pub const FIELD: &str = "fromLink";

/// Longest link a ticket keeps.
const MAX_URL: usize = 4000;

pub fn on(t: &Map<String, Value>) -> bool {
    t.get(FIELD).is_some_and(Value::is_object)
}

/// The field for a new ticket, or why the link can't be used.
pub fn field(url: &Value, title: &str, body: &str) -> Result<Value, String> {
    let bad = || "fromLink must be a web link (http or https)".to_string();
    let url = url.as_str().map(str::trim).ok_or_else(bad)?;
    let lower = url.to_ascii_lowercase();
    let rest = lower.strip_prefix("https://").or_else(|| lower.strip_prefix("http://")).ok_or_else(bad)?;
    if rest.is_empty() || rest.starts_with('/') || url.len() > MAX_URL || url.contains(char::is_whitespace) {
        return Err(bad());
    }
    let mut l = json!({ "url": url, "title": title });
    if says_more(url, body) {
        l["said"] = true.into();
    }
    Ok(l)
}

fn says_more(url: &str, body: &str) -> bool {
    !body.replace(url, "").trim().is_empty()
}

/// The field after the user changed the ticket's title or description (`change`), None when it stays.
pub fn by_user(t: &Map<String, Value>, change: &Map<String, Value>, at: &str) -> Option<Value> {
    let mut l = t.get(FIELD).filter(|l| l.is_object())?.clone();
    if change.get("title").is_some_and(|x| Some(x) != t.get("title")) {
        l["renamedAt"] = at.into();
    }
    if let Some(body) = change.get("body").and_then(Value::as_str) {
        l["said"] = says_more(l["url"].as_str().unwrap_or(""), body).into();
    }
    Some(l)
}

/// The scope line's answer: does the step change a screen? None without the line.
pub fn screen_changes(body: &str) -> Option<bool> {
    let mut found = None;
    for line in body.lines().map(|l| l.trim().trim_start_matches(['-', '*', ' '])) {
        if line.eq_ignore_ascii_case("Screen changes: yes") {
            return Some(true);
        }
        if line.eq_ignore_ascii_case("Screen changes: no") {
            found = Some(false);
        }
    }
    found
}

/// Why the ticket's own run can't start the work: text behind a link must never do it, only the user's words.
pub fn start_refusal(t: &Map<String, Value>, body: &str, asked: bool) -> Option<&'static str> {
    if !on(t) {
        return None;
    }
    if !asked && t[FIELD].get("said") != Some(&Value::Bool(true)) {
        return Some("The user hasn't picked a step yet. Suggest the next steps in your reply and wait for their answer.");
    }
    screen_changes(body).is_none().then_some("Save the picked step first, with 'Screen changes: no' or 'Screen changes: yes' under ## Scope in the description. Then move the ticket.")
}

/// The user gave the ticket its name since the link was pasted.
pub fn renamed(t: &Map<String, Value>) -> bool {
    let Some(left) = t.get(FIELD).and_then(|l| l.get("title")).and_then(Value::as_str) else { return false };
    let title = t.get("title").and_then(Value::as_str);
    // A proposal card's title is the teammate's too, unless the card kept the user's.
    let card = t.get(super::proposal_write::FIELD);
    let from_card = card.is_some_and(|c| c.get("title").and_then(Value::as_str) == title && c.get("keptTitle") != Some(&Value::Bool(true)));
    title != Some(left) && !from_card
}

/// The user's own words let a run replace the name they gave: asked at `at`, after they gave it.
pub fn may_rename(t: &Map<String, Value>, at: Option<&str>) -> bool {
    !renamed(t) || at.is_some_and(|at| t[FIELD].get("renamedAt").and_then(Value::as_str).unwrap_or("") < at)
}

/// The field after the teammate names the ticket `title`.
pub fn named(t: &Map<String, Value>, title: &str) -> Option<Value> {
    let mut l = t.get(FIELD).filter(|l| l.is_object())?.clone();
    l["title"] = title.into();
    Some(l)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_web_link_makes_a_link_ticket() {
        for ok in ["https://a.slack.com/archives/D1/p1", " http://localhost:3000/x "] {
            assert_eq!(field(&json!(ok), "Slack link", ok).unwrap(), json!({ "url": ok.trim(), "title": "Slack link" }));
        }
        for no in [json!("ftp://a.b"), json!("https://"), json!("https://a.b c"), json!("Reply"), json!(true), Value::Null] {
            assert!(field(&no, "x", "").is_err(), "{no}");
        }
        assert_eq!(field(&json!("https://a.b/c"), "x", "https://a.b/c\n\nSay no").unwrap()["said"], true);
    }

    #[test]
    fn only_the_users_words_start_the_work() {
        let t = |link: Value| json!({ "title": "x", "fromLink": link }).as_object().unwrap().clone();
        let (bare, said) = (t(json!({ "url": "u", "title": "x" })), t(json!({ "url": "u", "title": "x", "said": true })));
        let plan = "## Next step\nPay them\n\n## Scope\n- Screen changes: no";
        assert!(start_refusal(&bare, plan, false).is_some());
        assert!(start_refusal(&bare, plan, true).is_none() && start_refusal(&said, plan, false).is_none());
        assert!(start_refusal(&said, "## Next step\nPay them", true).is_some());
        assert!(start_refusal(&Map::new(), "", false).is_none());
    }

    #[test]
    fn a_name_given_during_the_reply_stays_but_an_asked_rename_works() {
        let t = json!({ "title": "Mine", "fromLink": { "url": "u", "title": "Slack link", "renamedAt": "2026-12-22T10:05" } }).as_object().unwrap().clone();
        assert!(!may_rename(&t, None) && !may_rename(&t, Some("2026-12-22T10:00")));
        assert!(may_rename(&t, Some("2026-12-22T10:06")));
    }
}
