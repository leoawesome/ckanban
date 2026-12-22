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

/// The fields to write on the ticket as a run ends, None when the run left no ideas.
pub fn patch(ticket: &Map<String, Value>, result: Option<&RunResult>, at: &str) -> Option<Map<String, Value>> {
    let ideas = &result?.ideas;
    if ideas.is_empty() {
        return None;
    }
    let mut list = ticket.get("ideas").and_then(Value::as_array).cloned().unwrap_or_default();
    for (n, i) in ideas.iter().enumerate() {
        list.push(json!({ "id": idea_id(at, n), "at": at, "title": i.title, "why": i.why }));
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
            verdict: None,
            try_it: None,
            ideas: ideas.iter().map(|(t, w)| Idea { title: (*t).into(), why: (*w).into() }).collect(),
            shape: None,
            way: None,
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
