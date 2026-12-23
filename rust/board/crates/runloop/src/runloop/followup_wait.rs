//! What a follow-up waits for (`followUp.wait`), the pure part: the board's restart, another ticket, a pull request.
//! `followup_waits.rs` looks and wakes. Its time (`dueAt`) stays the latest moment.
//!
//! Saved forms: `{kind: "restart"}`, `{kind: "ticket", board, id, title, seen?}` (`seen`: how that ticket's last run had
//! ended when the wait was set, so only a new end counts) and `{kind: "pr", url, number, events, base: {reviewsTo,
//! checksDone}, noticed?, happened?: {what, at}, blind?, fails?, told?}`. A follow-up without `wait` is one saved before
//! waits existed, or one with only a time.

use serde_json::{Map, Value, json};

use super::followup::iso_ms;
use crate::git::pr_look::{Look, Review, pr_link};
use crate::runs::js;

/// How often the pull requests that follow-ups wait for are looked at. A change is told at the next look, so what comes
/// within one period of it wakes the ticket once.
pub const PR_LOOK_MS: u64 = 90_000;
/// Looks that fail in a row before the ticket says it can't see the pull request.
pub const PR_BLIND_AFTER: u64 = 3;
/// Checks that finished less than this before the wait was set may be followed by others GitHub hasn't listed yet.
const CHECKS_SETTLE_MS: f64 = 90_000.0;
const PR_EVENTS: [&str; 3] = ["review", "checks", "merge"];
const TITLE_MAX: usize = 80;

/// What a `follow_up` call asks to wait for.
#[derive(Debug, Clone, PartialEq)]
pub enum Ask {
    Restart,
    Ticket { board: Option<String>, id: String },
    Pr { url: String, number: u64, events: Vec<String> },
}

/// Something that happened, and when (ISO).
#[derive(Debug, Clone, PartialEq)]
pub struct Event {
    pub what: String,
    pub at: String,
}

const SHAPE: &str = "waitsFor must be one of {\"restart\": true}, {\"ticket\": \"<ticket id>\", \"board\"?: \"<slug>\"} or {\"pullRequest\": \"<link>\", \"events\"?: [\"review\", \"checks\", \"merge\"]}";

/// The call's `waitsFor`; None: only a time.
pub fn parse_ask(v: Option<&Value>) -> Result<Option<Ask>, String> {
    let m = match v {
        None | Some(Value::Null) => return Ok(None),
        Some(Value::Object(m)) => m,
        Some(_) => return Err(SHAPE.into()),
    };
    let text = |k: &str| m.get(k).and_then(Value::as_str).map(js::trim).filter(|x| !x.is_empty());
    let kinds = ["restart", "ticket", "pullRequest"].iter().filter(|k| m.get(**k).is_some_and(|v| !v.is_null() && *v != Value::Bool(false))).count();
    if kinds != 1 {
        return Err(SHAPE.into());
    }
    if m.get("restart") == Some(&Value::Bool(true)) {
        return Ok(Some(Ask::Restart));
    }
    if let Some(id) = text("ticket") {
        return Ok(Some(Ask::Ticket { board: text("board").map(str::to_string), id: id.to_string() }));
    }
    let Some(link) = text("pullRequest") else { return Err(SHAPE.into()) };
    let Some((url, number)) = pr_link(link) else {
        return Err("pullRequest must be the pull request's link, like https://github.com/owner/repo/pull/12".into());
    };
    let events = match m.get("events") {
        None | Some(Value::Null) => PR_EVENTS.map(String::from).to_vec(),
        Some(Value::Array(a)) if !a.is_empty() && a.iter().all(|e| e.as_str().is_some_and(|e| PR_EVENTS.contains(&e))) => {
            PR_EVENTS.iter().filter(|e| a.iter().any(|x| x == **e)).map(|e| e.to_string()).collect()
        }
        Some(_) => return Err(SHAPE.into()),
    };
    Ok(Some(Ask::Pr { url, number, events }))
}

fn st<'a>(w: &'a Value, k: &str) -> &'a str {
    w.get(k).and_then(Value::as_str).unwrap_or("")
}

/// “Title”, short enough for one line.
pub fn named(title: &str) -> String {
    let t = js::trim(title);
    let cut = js::head16(t, TITLE_MAX);
    if cut.len() < t.len() { format!("“{}…”", cut.trim_end()) } else { format!("“{t}”") }
}

/// What it waits for, as words after "waits for".
pub fn words(w: &Value) -> Option<String> {
    match st(w, "kind") {
        "restart" => Some("the board restart".into()),
        "ticket" => Some(named(st(w, "title"))),
        "pr" => Some(format!("pull request {}", w["number"])),
        _ => None,
    }
}

/// `a`, `b`, and `c`.
fn joined(parts: &[String]) -> String {
    match parts {
        [] => String::new(),
        [one] => one.clone(),
        [rest @ .., last] => format!("{}, and {last}", rest.join(", ")),
    }
}

fn checks_words(l: &Look) -> String {
    match l.count("failing") {
        0 => "passed".into(),
        n => format!("finished, {n} failed"),
    }
}

/// Merged or closed: nothing more comes, whatever part of it was waited for.
fn over(l: &Look, n: &Value, now: &str) -> Option<Event> {
    let what = match l.state() {
        "MERGED" => format!("Pull request {n} was merged"),
        "CLOSED" => format!("Pull request {n} was closed without a merge"),
        _ => return None,
    };
    Some(Event { what, at: l.ended_at.clone().unwrap_or_else(|| now.to_string()) })
}

/// What had happened already when the wait is set, so nothing is set: it is over, or only its checks were asked for and
/// they are done.
pub fn pr_already(l: &Look, number: u64, events: &[String], now: &str) -> Option<Event> {
    if let Some(e) = over(l, &json!(number), now) {
        return Some(e);
    }
    let old = l.checks_at.as_deref().map(iso_ms).is_none_or(|at| iso_ms(now) - at >= CHECKS_SETTLE_MS);
    (events == ["checks"] && l.checks_done() && old)
        .then(|| Event { what: format!("The checks of pull request {number} {}", checks_words(l)), at: l.checks_at.clone().unwrap_or_else(|| now.to_string()) })
}

/// How the pull request stands when the wait is set, for the AI: what is there now doesn't wake it.
pub fn pr_now(l: &Look, at: impl Fn(&str) -> String) -> String {
    let checks = match (l.checks(), l.count("pending")) {
        (0, _) => "it has no checks yet".to_string(),
        (n, 0) => format!("its {n} checks {}", checks_words(l)),
        (n, p) => format!("{p} of its {n} checks are still going"),
    };
    let review = match l.reviews.last() {
        None => "nobody has reviewed it".to_string(),
        Some(r) => format!("its last review: {} by {} ({})", r.state.to_lowercase().replace('_', " "), r.by, at(&r.at)),
    };
    format!("It is open now: {checks}, and {review}. Only what comes after this wakes you.")
}

/// The saved form of a pull request wait. `look` None: it couldn't look yet, so the time it was set is the line.
pub fn pr_wait(url: &str, number: u64, events: &[String], look: Option<&Look>, now: &str) -> Value {
    let fresh = |l: &Look| l.checks_at.as_deref().map(iso_ms).is_some_and(|at| iso_ms(now) - at < CHECKS_SETTLE_MS);
    let base = match look {
        Some(l) => json!({
            "reviewsTo": l.reviews.last().map(|r| r.at.as_str()).unwrap_or(""),
            // Asked for its checks and some finished a moment ago: the next look tells whether that was all of them.
            "checksDone": if l.checks_done() && !(events == ["checks"] && fresh(l)) { json!(l.head()) } else { Value::Null },
        }),
        None => json!({ "reviewsTo": now, "checksDone": null, "unseen": true }),
    };
    json!({ "kind": "pr", "url": url, "number": number, "events": events, "base": base })
}

/// One look at a pull request a follow-up waits for: the wait after it. `sent`: its failed checks go to the AI by
/// themselves (`git::pr::auto_fix`), so they don't wake it too. A change is `noticed` at one look and `happened` at the
/// next; a merge or a close is told at once, as nothing follows it.
pub fn pr_step(w: &Value, l: &Look, sent: bool, now: &str) -> Value {
    let mut m: Map<String, Value> = w.as_object().cloned().unwrap_or_default();
    for k in ["blind", "fails"] {
        m.remove(k);
    }
    let n = w["number"].clone();
    if let Some(e) = over(l, &n, now) {
        m.remove("noticed");
        m.insert("happened".into(), json!({ "what": e.what, "at": e.at }));
        return Value::Object(m);
    }
    let asked = |k: &str| w["events"].as_array().is_none_or(|a| a.iter().any(|x| x == k));
    let mut base = w["base"].clone();
    if !base.is_object() {
        base = json!({});
    }
    // Its first look worked only now: checks that had finished before the wait was set are not news.
    if base.get("unseen").is_some() {
        let line = iso_ms(st(&base, "reviewsTo"));
        if l.checks_done() && l.checks_at.as_deref().map(iso_ms).is_some_and(|at| at < line) {
            base["checksDone"] = json!(l.head());
        }
        base.as_object_mut().map(|b| b.remove("unseen"));
    }
    if l.checks_done() {
        if sent && l.count("failing") > 0 {
            base["checksDone"] = json!(l.head());
        }
    } else {
        // Going again (a new commit, or run again): their next end is news.
        base["checksDone"] = Value::Null;
    }
    let to = iso_ms(st(&base, "reviewsTo"));
    let mut by: Vec<&Review> = Vec::new();
    if asked("review") {
        for r in l.reviews.iter().filter(|r| to.is_nan() || iso_ms(&r.at) > to) {
            by.retain(|x| x.by != r.by || x.state != r.state);
            by.push(r);
        }
    }
    let mut parts: Vec<String> = by
        .iter()
        .map(|r| match r.state.as_str() {
            "APPROVED" => format!("was approved by {}", r.by),
            "CHANGES_REQUESTED" => format!("got a request for changes from {}", r.by),
            _ => format!("was reviewed by {}", r.by),
        })
        .collect();
    let checks = asked("checks") && l.checks_done() && base["checksDone"] != json!(l.head());
    let what = if checks && parts.is_empty() {
        format!("The checks of pull request {n} {}", checks_words(l))
    } else {
        if checks {
            parts.push(format!("its checks {}", checks_words(l)));
        }
        format!("Pull request {n} {}", joined(&parts))
    };
    m.insert("base".into(), base);
    if !checks && by.is_empty() {
        m.remove("noticed");
    } else if m.contains_key("noticed") {
        let at = by.iter().map(|r| r.at.as_str()).chain(l.checks_at.as_deref().filter(|_| checks)).max().unwrap_or(now);
        m.insert("happened".into(), json!({ "what": what, "at": at }));
    } else {
        m.insert("noticed".into(), json!(now));
    }
    Value::Object(m)
}

/// The wait after a look that failed for `why`, and whether the ticket says so now (once per wait).
pub fn pr_failed(w: &Value, why: &str) -> (Value, bool) {
    let mut m: Map<String, Value> = w.as_object().cloned().unwrap_or_default();
    if m.contains_key("blind") {
        return (Value::Object(m), false);
    }
    let fails = m.get("fails").and_then(Value::as_u64).unwrap_or(0) + 1;
    if fails < PR_BLIND_AFTER {
        m.insert("fails".into(), json!(fails));
        return (Value::Object(m), false);
    }
    m.remove("fails");
    m.insert("blind".into(), json!(why));
    let tell = m.insert("told".into(), json!(true)).is_none();
    (Value::Object(m), tell)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::pr_look::parse_look;

    const NOW: &str = "2026-12-23T12:00:00.000Z";
    const URL: &str = "https://github.com/o/r/pull/7";

    fn all() -> Vec<String> {
        PR_EVENTS.map(String::from).to_vec()
    }
    fn check(done: Option<(&str, &str)>) -> Value {
        json!({ "name": "t", "status": if done.is_some() { "COMPLETED" } else { "IN_PROGRESS" }, "conclusion": done.map(|d| d.0), "completedAt": done.map(|d| d.1) })
    }
    fn review(by: &str, state: &str, at: &str) -> Value {
        json!({ "author": { "login": by }, "state": state, "submittedAt": at })
    }
    fn look(state: &str, head: &str, checks: &[Value], reviews: &[Value]) -> Look {
        parse_look(URL, &json!({ "number": 7, "state": state, "headRefOid": head, "statusCheckRollup": checks, "reviews": reviews, "mergedAt": null }), NOW)
    }
    fn told(w: &Value) -> Option<&str> {
        w["happened"]["what"].as_str()
    }

    #[test]
    fn asks() {
        assert_eq!(parse_ask(None), Ok(None));
        assert_eq!(parse_ask(Some(&json!({ "restart": true }))), Ok(Some(Ask::Restart)));
        assert_eq!(parse_ask(Some(&json!({ "ticket": " t_1 ", "restart": false }))), Ok(Some(Ask::Ticket { board: None, id: "t_1".into() })));
        assert_eq!(parse_ask(Some(&json!({ "pullRequest": URL, "events": ["merge", "review"] }))), Ok(Some(Ask::Pr { url: URL.into(), number: 7, events: vec!["review".into(), "merge".into()] })));
        for bad in [json!("restart"), json!({}), json!({ "restart": "yes" }), json!({ "restart": true, "ticket": "t" }), json!({ "pullRequest": "7" }), json!({ "pullRequest": URL, "events": [] }), json!({ "pullRequest": URL, "events": ["comment"] })] {
            assert!(parse_ask(Some(&bad)).is_err(), "{bad}");
        }
    }

    #[test]
    fn checks_wake_when_all_are_done_once_per_time_they_ran() {
        let going = look("OPEN", "a", &[check(None)], &[]);
        let done = look("OPEN", "a", &[check(Some(("FAILURE", "2026-12-23T12:05:00Z")))], &[]);
        let w = pr_step(&pr_wait(URL, 7, &all(), Some(&going), NOW), &going, false, NOW);
        assert!(w.get("noticed").is_none() && told(&w).is_none());
        let w = pr_step(&w, &done, false, NOW);
        assert!(w.get("noticed").is_some() && told(&w).is_none(), "a first look only notices it");
        assert_eq!(told(&pr_step(&w, &done, false, NOW)), Some("The checks of pull request 7 finished, 1 failed"));
        // Another check started meanwhile: they aren't done.
        assert!(pr_step(&w, &going, false, NOW).get("noticed").is_none());
        // Done before the wait: not news, until they run again.
        let w = pr_wait(URL, 7, &all(), Some(&done), NOW);
        let w = pr_step(&pr_step(&w, &done, false, NOW), &done, false, NOW);
        assert!(told(&w).is_none() && w.get("noticed").is_none());
        let w = pr_step(&pr_step(&pr_step(&w, &going, false, NOW), &done, false, NOW), &done, false, NOW);
        assert!(told(&w).is_some());
    }

    #[test]
    fn failed_checks_the_board_sends_itself_dont_wake_too() {
        let going = look("OPEN", "a", &[check(None)], &[]);
        let failed = look("OPEN", "a", &[check(Some(("FAILURE", "2026-12-23T12:05:00Z")))], &[]);
        let mut w = pr_wait(URL, 7, &all(), Some(&going), NOW);
        for sent in [true, true, false] {
            w = pr_step(&w, &failed, sent, NOW);
            assert!(told(&w).is_none() && w.get("noticed").is_none());
        }
        // A review still does.
        let seen = look("OPEN", "a", &[check(Some(("FAILURE", "2026-12-23T12:05:00Z")))], &[review("ann", "CHANGES_REQUESTED", "2026-12-23T12:06:00Z")]);
        w = pr_step(&pr_step(&w, &seen, true, NOW), &seen, true, NOW);
        assert_eq!(told(&w), Some("Pull request 7 got a request for changes from ann"));
    }

    #[test]
    fn several_changes_are_told_together_and_a_merge_at_once() {
        let open = look("OPEN", "a", &[check(None)], &[review("old", "COMMENTED", "2026-12-23T11:00:00Z")]);
        let w = pr_wait(URL, 7, &all(), Some(&open), NOW);
        let one = look("OPEN", "a", &[check(None)], &[review("old", "COMMENTED", "2026-12-23T11:00:00Z"), review("ann", "APPROVED", "2026-12-23T12:01:00Z")]);
        let two = look("OPEN", "a", &[check(Some(("SUCCESS", "2026-12-23T12:02:00Z")))], &[review("ann", "APPROVED", "2026-12-23T12:01:00Z"), review("bo", "COMMENTED", "2026-12-23T12:02:00Z")]);
        let w = pr_step(&pr_step(&w, &one, false, NOW), &two, false, NOW);
        assert_eq!(told(&w), Some("Pull request 7 was approved by ann, was reviewed by bo, and its checks passed"));
        let w = pr_step(&pr_wait(URL, 7, &["checks".into()], Some(&open), NOW), &look("MERGED", "a", &[], &[]), false, NOW);
        assert_eq!(told(&w), Some("Pull request 7 was merged"));
        let only = pr_wait(URL, 7, &["merge".into()], Some(&open), NOW);
        assert!(pr_step(&only, &two, false, NOW).get("noticed").is_none());
    }

    #[test]
    fn what_happened_before_is_said_at_once() {
        let done = look("OPEN", "a", &[check(Some(("SUCCESS", "2026-12-23T10:00:00Z")))], &[]);
        assert_eq!(pr_already(&done, 7, &["checks".into()], NOW).unwrap().what, "The checks of pull request 7 passed");
        assert_eq!(pr_already(&done, 7, &all(), NOW), None);
        assert_eq!(pr_already(&look("CLOSED", "a", &[], &[]), 7, &all(), NOW).unwrap().what, "Pull request 7 was closed without a merge");
        // Finished a moment ago: others may still start, so the looks decide.
        let just = look("OPEN", "a", &[check(Some(("SUCCESS", "2026-12-23T11:59:30Z")))], &[]);
        assert_eq!(pr_already(&just, 7, &["checks".into()], NOW), None);
        let w = pr_wait(URL, 7, &["checks".into()], Some(&just), NOW);
        assert!(told(&pr_step(&pr_step(&w, &just, false, NOW), &just, false, NOW)).is_some());
    }

    #[test]
    fn a_look_that_fails_is_said_once_and_what_came_meanwhile_counts() {
        let mut w = pr_wait(URL, 7, &all(), None, NOW);
        let mut said = 0;
        for _ in 0..6 {
            let (next, tell) = pr_failed(&w, "GitHub couldn't be reached");
            w = next;
            said += tell as u32;
        }
        assert_eq!((said, w["blind"].as_str()), (1, Some("GitHub couldn't be reached")));
        let seen = look("OPEN", "a", &[check(Some(("SUCCESS", "2026-12-23T10:00:00Z")))], &[review("old", "APPROVED", "2026-12-23T11:00:00Z"), review("ann", "APPROVED", "2026-12-23T12:01:00Z")]);
        w = pr_step(&w, &seen, false, NOW);
        assert!(w.get("blind").is_none());
        assert_eq!(told(&pr_step(&w, &seen, false, NOW)), Some("Pull request 7 was approved by ann"));
        for _ in 0..4 {
            let (next, tell) = pr_failed(&w, "x");
            w = next;
            assert!(!tell, "said once per wait");
        }
    }

    #[test]
    fn names_are_cut() {
        assert_eq!(named("Short"), "“Short”");
        assert!(named(&"x".repeat(200)).chars().count() < 90);
        assert_eq!(words(&json!({ "kind": "new thing" })), None);
    }
}
