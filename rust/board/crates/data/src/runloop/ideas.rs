//! "Ideas I didn't act on": changes a run wanted to make outside its ticket, from its result line's `ideas`.
//!
//! The ticket keeps them in `ideas` (`{id, at, title, why}`, oldest first, the newest `MAX_KEPT`); the user's answer to
//! each (made into a Backlog ticket, or dismissed) is in `ideaCards[id]`, written by the `idea-cards` route.

use serde_json::{Map, Value, json};

use crate::runs::result::RunResult;

/// Ideas a ticket keeps (the chat shows each run's after its reply).
pub const MAX_KEPT: usize = 30;

/// An idea's id: its run's end time without punctuation, then its place in that run's list.
pub fn idea_id(at: &str, n: usize) -> String {
    let t: String = at.chars().filter(char::is_ascii_alphanumeric).collect();
    format!("i{t}-{n}")
}

/// An idea's title without case, spacing and punctuation, to tell a repeat. A title of signs alone stays as it is.
pub fn same_title(title: &str) -> String {
    let words: String = title.to_lowercase().chars().map(|c| if c.is_alphanumeric() || "+#".contains(c) { c } else { ' ' }).collect();
    let words = words.split_whitespace().collect::<Vec<_>>().join(" ");
    if words.is_empty() { title.trim().to_string() } else { words }
}

/// The fields to write on the ticket as a run ends, None when the run left no ideas, or only ones the user answered
/// before. A repeat of one still open takes its place.
pub fn patch(ticket: &Map<String, Value>, result: Option<&RunResult>, at: &str) -> Option<Map<String, Value>> {
    let ideas = &result?.ideas;
    if ideas.is_empty() {
        return None;
    }
    let mut list = ticket.get("ideas").and_then(Value::as_array).cloned().unwrap_or_default();
    let answered = |i: &Value| i.get("id").and_then(Value::as_str).and_then(|id| ticket.get("ideaCards")?.get(id)).is_some_and(|c| !c.is_null());
    let title_of = |i: &Value| same_title(i.get("title").and_then(Value::as_str).unwrap_or(""));
    let mut new = false;
    for (n, i) in ideas.iter().enumerate() {
        let title = same_title(&i.title);
        if list.iter().any(|x| answered(x) && title_of(x) == title) {
            continue;
        }
        new = true;
        list.retain(|x| title_of(x) != title);
        list.push(json!({ "id": idea_id(at, n), "at": at, "title": i.title, "why": i.why }));
    }
    if !new {
        return None;
    }
    let cut = list.len().saturating_sub(MAX_KEPT);
    let mut p = Map::new();
    p.insert("ideas".into(), Value::Array(list.split_off(cut)));
    Some(p)
}

/// The idea with this id on the ticket.
pub fn find<'a>(ticket: &'a Map<String, Value>, id: &str) -> Option<&'a Map<String, Value>> {
    ticket.get("ideas")?.as_array()?.iter().filter_map(Value::as_object).find(|i| i.get("id").and_then(Value::as_str) == Some(id))
}

/// The new ticket's description: the idea, then where it came from.
pub fn ticket_body(why: &str, from_id: &str, from_title: &str) -> String {
    let why = why.trim();
    let from = format!("A run of ticket {from_id} (\"{from_title}\") noticed this while working on it and left it alone, since that ticket didn't ask for it.");
    if why.is_empty() { from } else { format!("{why}\n\n{from}") }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runs::result::Idea;

    fn res(ideas: &[(&str, &str)]) -> RunResult {
        RunResult {
            status: "done".into(),
            pr_url: None,
            pr_urls: vec![],
            summary: "s".into(),
            quiet: false,
            acted: vec![],
            verdict: None,
            try_it: None,
            ideas: ideas.iter().map(|(t, w)| Idea { title: (*t).into(), why: (*w).into() }).collect(),
            way: None,
            close_on_merge: None,
        }
    }

    #[test]
    fn ideas_are_added_with_ids() {
        let p = patch(&Map::new(), Some(&res(&[("Rename foo", "clearer"), ("Split bar", "")])), "2026-12-10T01:02:03.004Z").unwrap();
        let l = p["ideas"].as_array().unwrap();
        assert_eq!(l.len(), 2);
        assert_eq!(l[0], json!({ "id": "i20261210T010203004Z-0", "at": "2026-12-10T01:02:03.004Z", "title": "Rename foo", "why": "clearer" }));
        assert_eq!(l[1]["id"], "i20261210T010203004Z-1");
    }

    #[test]
    fn no_ideas_writes_nothing() {
        assert!(patch(&Map::new(), Some(&res(&[])), "a").is_none());
        assert!(patch(&Map::new(), None, "a").is_none());
    }

    #[test]
    fn an_answered_idea_does_not_come_back_and_an_open_one_is_replaced() {
        let first = patch(&Map::new(), Some(&res(&[("Rename `foo`", "old"), ("Split bar", ""), ("Drop baz.", ""), ("Move qux", "old")])), "1").unwrap();
        let mut t = first.clone();
        t.insert("ideaCards".into(), json!({ "i1-0": { "state": "dismissed" }, "i1-1": { "state": "ticket" }, "i1-2": { "state": "doing" } }));
        // Every kind of answer counts, whatever the case and punctuation; nothing left: nothing is written.
        assert!(patch(&t, Some(&res(&[("rename foo", "again"), ("Split: bar!", ""), ("DROP  baz", "")])), "2").is_none());
        let p = patch(&t, Some(&res(&[("Rename foo", "again"), ("move qux.", "new"), ("Rename foo 2", "")])), "2").unwrap();
        let got: Vec<_> = p["ideas"].as_array().unwrap().iter().map(|i| (i["id"].as_str().unwrap(), i["title"].as_str().unwrap(), i["why"].as_str().unwrap())).collect();
        assert_eq!(got, [("i1-0", "Rename `foo`", "old"), ("i1-1", "Split bar", ""), ("i1-2", "Drop baz.", ""), ("i2-1", "move qux.", "new"), ("i2-2", "Rename foo 2", "")]);
    }

    #[test]
    fn titles_that_differ_only_in_a_sign_or_script_stay_apart() {
        let t = patch(&Map::new(), Some(&res(&[("🚀", ""), ("改名", ""), ("Support C++", "")])), "1").unwrap();
        let p = patch(&t, Some(&res(&[("🔥", ""), ("改字", ""), ("Support C#", "")])), "2").unwrap();
        assert_eq!(p["ideas"].as_array().unwrap().len(), 6);
    }

    #[test]
    fn a_list_saved_with_repeats_stays_until_that_idea_comes_again() {
        let old = |id: &str, title: &str| json!({ "id": id, "at": "0", "title": title, "why": "" });
        let mut t = Map::new();
        t.insert("ideas".into(), json!([old("a", "Same"), old("b", "same"), old("c", "Other"), old("d", "Other")]));
        t.insert("ideaCards".into(), json!({ "a": { "state": "dismissed" } }));
        let ids = |p: Map<String, Value>| p["ideas"].as_array().unwrap().iter().map(|i| i["id"].as_str().unwrap().to_string()).collect::<Vec<_>>();
        assert!(patch(&t, Some(&res(&[("Same", "")])), "9").is_none());
        assert_eq!(ids(patch(&t, Some(&res(&[("New", "")])), "9").unwrap()), ["a", "b", "c", "d", "i9-0"]);
        assert_eq!(ids(patch(&t, Some(&res(&[("Other", "")])), "9").unwrap()), ["a", "b", "i9-0"]);
    }

    #[test]
    fn the_list_keeps_the_newest() {
        let mut t = Map::new();
        t.insert("ideas".into(), Value::Array((0..MAX_KEPT).map(|i| json!({ "id": i.to_string(), "at": "old", "title": "x", "why": "" })).collect()));
        let p = patch(&t, Some(&res(&[("new", "")])), "new").unwrap();
        let l = p["ideas"].as_array().unwrap();
        assert_eq!(l.len(), MAX_KEPT);
        assert_eq!(l[0]["id"], "1");
        assert_eq!(l.last().unwrap()["title"], "new");
        assert_eq!(find(&p, "inew-0").unwrap()["title"], "new");
        assert!(find(&p, "nope").is_none());
    }

    #[test]
    fn the_body_says_where_it_came_from() {
        assert_eq!(ticket_body(" clearer ", "t_1", "Fix login"), "clearer\n\nA run of ticket t_1 (\"Fix login\") noticed this while working on it and left it alone, since that ticket didn't ask for it.");
        assert!(ticket_body("", "t_1", "x").starts_with("A run of ticket"));
    }
}
