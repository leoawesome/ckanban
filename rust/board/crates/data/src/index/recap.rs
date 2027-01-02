//! `GET /api/tickets?scope=since&since=<ISO>`: the "Since you left" window's rows, every board's cards that changed
//! after `since` (or run now), sorted into Needs you, Still working and Finished.
//!
//! Fast on big boards: the pick walks each board's in-memory listing (the index keeps parsed tickets by mtime and
//! size, so no file is read) and compares `updatedAt` text; only the cards it keeps get their attention worked out, and
//! only the Finished rows it sends (at most `limit`) read a comment file for their line: the other two groups, which are
//! sent whole, take theirs from memory.

use std::collections::{BTreeMap, HashSet};

use serde_json::{Map, Value, json};

use super::ask::without_result;
use super::family::{feature_root, main_of};
use super::routes::{Answer, Reads, ask_of, js_number, param};
use super::store::BoardList;
use super::ticket::Tk;
use super::view::attention_of;

/// Finished rows sent when `limit` is missing; the window then says how many more there are.
pub const SINCE_LIMIT: usize = 30;
const SINCE_MAX: usize = 100;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Group {
    Needs,
    Working,
    Finished,
}

impl Group {
    fn word(self) -> &'static str {
        match self {
            Group::Needs => "needs",
            Group::Finished => "finished",
            Group::Working => "working",
        }
    }
}

/// The card a ticket shows on: itself, or for a task without its own card, its main ticket (else its family's top).
/// None: no card (a hidden sub-card, or a task with no main ticket).
pub fn card_of(list: &BoardList, i: usize) -> Option<usize> {
    let t = list.at(i);
    if t.corrupt {
        return None;
    }
    if !t.tool {
        return t.on_board().then_some(i);
    }
    if t.show_true {
        return Some(i);
    }
    main_of(list, t).or_else(|| feature_root(list, &t.id)).filter(|&m| m != i && list.at(m).on_board())
}

/// When a run of it ended, or it moved to Done, whichever is later ("" for neither).
pub fn ended_at(t: &Tk) -> String {
    let run = t.s("runEndedAt").unwrap_or("");
    let done = if t.status == "done" { t.s("doneAt").unwrap_or("") } else { "" };
    run.max(done).to_string()
}

/// Every card on the board that changed after `since` (its own `updatedAt`, or a task of it), or one of whose
/// tickets runs now: card index then the tickets that brought it in, in listing order.
pub fn changed_cards(list: &BoardList, since: &str, running: &dyn Fn(&str) -> bool) -> BTreeMap<usize, Vec<usize>> {
    let mut out: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
    for (i, t) in list.tickets.iter().enumerate() {
        if t.updated_at.as_str() <= since && !running(&t.id) {
            continue;
        }
        if let Some(c) = card_of(list, i) {
            out.entry(c).or_default().push(i);
        }
    }
    out
}

/// A card's group: Needs you when it waits on the user, Still working when one of its tickets runs, Finished when one
/// ended a run or moved to Done after `since`; with the ticket that decided it. None: it only changed in other ways.
pub fn group_of(list: &BoardList, card: usize, members: &[usize], since: &str, needs: bool, running: &dyn Fn(&str) -> bool) -> Option<(Group, usize)> {
    if needs {
        return Some((Group::Needs, card));
    }
    let mut all: Vec<usize> = vec![card];
    all.extend(members.iter().copied().filter(|&m| m != card));
    if let Some(&r) = all.iter().find(|&&m| running(&list.at(m).id)) {
        return Some((Group::Working, r));
    }
    all.iter()
        .map(|&m| (ended_at(list.at(m)), m))
        .filter(|(at, _)| at.as_str() > since)
        .max_by(|a, b| a.0.cmp(&b.0))
        .map(|(_, m)| (Group::Finished, m))
}

/// A Needs you row's line: what the ticket asks, to try or is blocked by, as the Inbox says it, else its label. A blocked
/// or failed ticket keeps the word: its button only says "Open".
fn needs_line(t: &Tk, attention: &Value, session: Option<&Value>) -> String {
    let label = attention.get("label").and_then(Value::as_str).unwrap_or("");
    match ask_of(t, attention, session) {
        Some(why) if matches!(attention.get("kind").and_then(Value::as_str), Some("blocked" | "failed")) => format!("{label}: {why}"),
        Some(ask) => ask,
        None => label.to_string(),
    }
}

struct Pick {
    slug: String,
    name: Value,
    list: std::sync::Arc<BoardList>,
    card: usize,
    group: Group,
    by: usize,
    attention: Value,
    /// Latest change among its tickets.
    changed: String,
    /// When it started waiting, its run started or it ended: the row's time, and the order inside a group. The latest
    /// change won't do for that: opening a ticket saves that it was seen, and its row would jump to the top.
    at: Value,
}

impl Reads {
    /// `GET /api/tickets?scope=since&since=<ISO>&limit=<n>`.
    pub fn since(&self, query: &str) -> Answer {
        let since = param(query, "since").unwrap_or_default();
        if since.trim().is_empty() {
            return (400, json!({ "error": "since is required (an ISO time)" }));
        }
        let lim = js_number(param(query, "limit").as_deref()).floor();
        let limit = if lim.is_nan() || lim <= 0.0 { SINCE_LIMIT } else { (lim as usize).min(SINCE_MAX) };
        let live = &*self.live;
        let mut picks: Vec<Pick> = Vec::new();
        for profile in self.data().list_profiles().unwrap_or_default() {
            let Some(slug) = profile.slug().map(str::to_string) else { continue };
            let name = profile.name();
            let list = self.index.list(&slug);
            let running = |id: &str| live.running(&slug, id);
            let cards = changed_cards(&list, &since, &running);
            if cards.is_empty() {
                continue;
            }
            let inboxable = list.inboxable();
            for (card, members) in cards {
                let t = list.at(card);
                let attention = if inboxable.binary_search(&card).is_ok() {
                    let session = t.s("sessionId").filter(|s| !s.is_empty()).and_then(|s| live.session(s));
                    attention_of(self.index.root(), &slug, &list, t, live, session.as_ref()).0
                } else {
                    Value::Null
                };
                let Some((group, by)) = group_of(&list, card, &members, &since, !attention.is_null(), &running) else { continue };
                let changed = members.iter().map(|&m| list.at(m).updated_at.clone()).max().unwrap_or_default();
                let at = match group {
                    Group::Needs => attention.get("since").cloned().unwrap_or(Value::Null),
                    Group::Working => list.at(by).get("runStartedAt").cloned().unwrap_or(Value::Null),
                    Group::Finished => Value::String(ended_at(list.at(by))),
                };
                picks.push(Pick { slug: slug.clone(), name: name.clone(), list: list.clone(), card, group, by, attention, changed, at });
            }
        }
        picks.sort_by(|a, b| a.group.cmp(&b.group).then_with(|| b.at.as_str().cmp(&a.at.as_str())));
        let count = |g: Group| picks.iter().filter(|p| p.group == g).count();
        let counts = json!({ "needs": count(Group::Needs), "finished": count(Group::Finished), "working": count(Group::Working) });
        let boards: HashSet<&str> = picks.iter().map(|p| p.slug.as_str()).collect();
        let rows: Vec<Value> = picks.iter().take(count(Group::Needs) + count(Group::Working) + limit).map(|p| self.recap_row(p)).collect();
        (200, json!({ "tickets": rows, "total": picks.len(), "counts": counts, "boards": boards.len() }))
    }

    /// Read a result only after the card has made the page.
    pub fn finished_line(&self, slug: &str, by: &Tk) -> String {
        let session = by.s("sessionId").filter(|s| !s.is_empty()).and_then(|s| self.live.session(s));
        let last = session.as_ref().and_then(|s| s.get("lastMessage")).filter(|m| m.get("role").and_then(Value::as_str) == Some("assistant"));
        let shown = |text: &str| Some(without_result(text).trim().to_string()).filter(|x| !x.is_empty());
        let text = last.and_then(|m| m.get("text")).and_then(Value::as_str).and_then(shown)
            .or_else(|| self.viewer.comments.last_ai(&self.index.ticket_dir(slug, &by.id)).and_then(|c| shown(&c)))
            .unwrap_or_else(|| by.s("lastActivity").unwrap_or("").to_string());
        super::cmdbar::cap(&text)
    }

    fn recap_row(&self, p: &Pick) -> Value {
        let card = p.list.at(p.card);
        let by = p.list.at(p.by);
        let session = || by.s("sessionId").filter(|s| !s.is_empty()).and_then(|s| self.live.session(s));
        let activity = || by.s("lastActivity").unwrap_or("").to_string();
        let line = match p.group {
            Group::Needs => needs_line(card, &p.attention, session().as_ref()),
            Group::Working => activity(),
            Group::Finished => self.finished_line(&p.slug, by),
        };
        let mut m = Map::new();
        m.insert("profile".into(), p.slug.clone().into());
        m.insert("profileName".into(), p.name.clone());
        m.insert("id".into(), card.id.clone().into());
        m.insert("title".into(), card.title.clone().into());
        m.insert("status".into(), card.status.clone().into());
        m.insert("group".into(), p.group.word().into());
        m.insert("line".into(), line.into());
        m.insert("at".into(), p.at.clone());
        m.insert("changedAt".into(), p.changed.clone().into());
        if !p.attention.is_null() {
            m.insert("attention".into(), p.attention.clone());
        }
        if by.id != card.id {
            m.insert("via".into(), json!({ "id": by.id, "title": by.title }));
        }
        Value::Object(m)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::index::family::tests::board;

    #[test]
    fn a_needs_row_says_what_is_needed() {
        let l = board(vec![
            json!({"id": "try", "title": "Cart", "status": "review", "order": 1, "tryIt": {"text": "Open the cart"}}),
            json!({"id": "why", "title": "Pay", "status": "review", "order": 2, "outcome": "blocked"}),
            json!({"id": "old", "title": "Old", "status": "review", "order": 3}),
            json!({"id": "bad", "title": "Bad", "status": "review", "order": 4, "outcome": "failed", "error": "boom\nmore"}),
        ]);
        let said = |text: &str| json!({"lastMessage": {"role": "assistant", "text": text}});
        let line = |id: &str, kind: &str, label: &str, session: Option<Value>| {
            needs_line(l.at(l.idx(id).unwrap()), &json!({"kind": kind, "label": label}), session.as_ref())
        };
        assert_eq!(line("try", "review", "Ready for review", None), "Try this: Open the cart");
        assert_eq!(line("old", "questions", "Needs your answer", Some(said("Two logos.\n\n**Which one goes on the bags?**"))), "Which one goes on the bags?");
        assert_eq!(line("why", "blocked", "Blocked", Some(said("I need a login."))), "Blocked: I need a login.");
        // Nothing to say it with, or a label that is the reason itself: today's words.
        assert_eq!(line("old", "review", "Ready for review", None), "Ready for review");
        assert_eq!(line("why", "blocked", "Plan stuck", Some(said("I need a login."))), "Plan stuck");
        assert_eq!(line("why", "blocked", "Blocked", None), "Blocked");
        // A failure keeps the word too, before its reason.
        assert_eq!(line("bad", "failed", "Run failed", None), "Run failed: boom");
    }

    #[test]
    fn picks_changed_cards_and_rolls_tasks_up() {
        let l = board(vec![
            json!({"id": "m", "title": "Main", "status": "in_progress", "order": 1, "main": true, "updatedAt": "2026-01-01T00:00:00.000Z"}),
            json!({"id": "t1", "title": "Task", "status": "done", "order": 2, "tool": true, "partOf": "m", "updatedAt": "2026-01-02T10:00:00.000Z", "runEndedAt": "2026-01-02T10:00:00.000Z"}),
            json!({"id": "old", "title": "Old", "status": "done", "order": 3, "updatedAt": "2026-01-01T00:00:00.000Z"}),
            json!({"id": "run", "title": "Runs", "status": "in_progress", "order": 4, "updatedAt": "2026-01-01T00:00:00.000Z"}),
            json!({"id": "fin", "title": "Fin", "status": "done", "order": 5, "updatedAt": "2026-01-02T11:00:00.000Z", "doneAt": "2026-01-02T11:00:00.000Z"}),
            json!({"id": "edit", "title": "Edited", "status": "backlog", "order": 6, "updatedAt": "2026-01-02T11:00:00.000Z"}),
            json!({"id": "sub", "title": "Hidden", "status": "done", "order": 7, "parentId": "edit", "showOnBoard": false, "updatedAt": "2026-01-02T11:00:00.000Z"}),
        ]);
        let since = "2026-01-02T00:00:00.000Z";
        let running = |id: &str| id == "run";
        let cards = changed_cards(&l, since, &running);
        let ids: Vec<&str> = cards.keys().map(|&c| l.at(c).id.as_str()).collect();
        assert_eq!(ids, ["m", "run", "fin", "edit"]);
        let group = |id: &str| {
            let c = l.idx(id).unwrap();
            group_of(&l, c, &cards[&c], since, false, &running).map(|(g, by)| (g, l.at(by).id.clone()))
        };
        assert_eq!(group("m"), Some((Group::Finished, "t1".into())));
        assert_eq!(group("run"), Some((Group::Working, "run".into())));
        assert_eq!(group("fin"), Some((Group::Finished, "fin".into())));
        assert_eq!(group("edit"), None);
        let m = l.idx("m").unwrap();
        assert_eq!(group_of(&l, m, &cards[&m], since, true, &running).map(|x| x.0), Some(Group::Needs));
    }
    /// A board of 40 finished tickets, one that waits on the user and one at work (`run`).
    fn big_board(root: &std::path::Path) -> Reads {
        let write = |id: &str, fields: &str| {
            let dir = root.join(format!("profiles/b/tickets/{id}"));
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("ticket.md"), format!("---\nid: {id}\ntitle: {id}\n{fields}\n---\n")).unwrap();
            dir
        };
        for i in 10..50 {
            let dir = write(&format!("t_{i}"), &format!("status: done\nupdatedAt: 2026-12-02T10:{i}:00.000Z\ndoneAt: 2026-12-02T10:{i}:00.000Z"));
            let text = format!("Did {i}.\n\nCKANBAN_RESULT: {{\"status\":\"done\",\"summary\":\"x\"}}");
            std::fs::write(dir.join("comments.jsonl"), format!("{}\n", json!({"author": "ai", "text": text}))).unwrap();
        }
        write("run", "status: in_progress\nupdatedAt: 2026-12-02T09:00:00.000Z");
        write("ask", "status: review\noutcome: blocked\nupdatedAt: 2026-12-02T08:00:00.000Z\nrunEndedAt: 2026-12-02T08:00:00.000Z");
        std::fs::write(root.join("profiles/b/profile.json"), r#"{"name":"B","slug":"b","path":"/b"}"#).unwrap();
        Reads::new(crate::index::Index::new(root), std::sync::Arc::new(crate::index::routes::tests::OneRuns("run")))
    }

    #[test]
    fn the_limit_cuts_only_finished_rows() {
        let d = tempfile::tempdir().unwrap();
        let v = big_board(d.path()).since("scope=since&since=2026-12-01T00:00:00.000Z&limit=3").1;
        assert_eq!(v["counts"], json!({"needs": 1, "finished": 40, "working": 1}));
        assert_eq!(v["total"], 42);
        let ids: Vec<&str> = v["tickets"].as_array().unwrap().iter().map(|t| t["id"].as_str().unwrap()).collect();
        assert_eq!(ids, ["ask", "run", "t_49", "t_48", "t_47"]);
    }

    /// Opening a ticket saves that it was seen, which moves its `updatedAt`: back in the window its row must not jump.
    #[test]
    fn opening_a_finished_ticket_does_not_move_its_row() {
        let d = tempfile::tempdir().unwrap();
        let ids = |reads: Reads| -> Vec<String> {
            let v = reads.since("scope=since&since=2026-12-01T00:00:00.000Z&limit=100").1;
            v["tickets"].as_array().unwrap().iter().map(|t| t["id"].as_str().unwrap().to_string()).collect()
        };
        let before = ids(big_board(d.path()));
        let file = d.path().join("profiles/b/tickets/t_20/ticket.md");
        let text = std::fs::read_to_string(&file).unwrap();
        std::fs::write(&file, text.replacen("updatedAt: 2026-12-02T10:20:00.000Z", "updatedAt: 2026-12-03T00:00:00.000Z\nseenAt: 2026-12-03T00:00:00.000Z", 1)).unwrap();
        let after = Reads::new(crate::index::Index::new(d.path()), std::sync::Arc::new(crate::index::routes::tests::OneRuns("run")));
        assert_eq!(after.index.list("b").get("t_20").unwrap().updated_at, "2026-12-03T00:00:00.000Z");
        assert_eq!(ids(after), before);
    }

    #[test]
    fn a_finished_row_never_shows_the_result_line() {
        let d = tempfile::tempdir().unwrap();
        let v = big_board(d.path()).since("scope=since&since=2026-12-01T00:00:00.000Z").1;
        let row = v["tickets"].as_array().unwrap().iter().find(|t| t["id"] == "t_49").unwrap();
        assert_eq!(row["line"], "Did 49.");
    }
}
