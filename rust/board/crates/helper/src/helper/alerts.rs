//! The Alerts page and its number: urgent alerts that still wait on the user (`GET /api/messages/alerts`, `unread`
//! in every `/api/messages` answer and in `messages.updated`).
//!
//! An alert is a non-held `urgent` message, or a practice alert. Reminders fold into their alert (by the wait record
//! they were sent for, else by the item `key`) and never count on their own; an urgent message sent again for the
//! same wait records joins the same alert. Summaries, digests, held rows, pause notes, fallbacks, direct messages and
//! tests are never alerts.
//!
//! An alert is open while the user hasn't tapped Stop reminders or Not urgent on any of its messages and at least one of its
//! tickets still waits: the ticket exists, its wait record is open, and it wasn't opened after the newest urgent
//! message. A practice alert is open until its tap, a newer practice alert, or a day after it was sent. An urgent
//! alert about no ticket (like "Browser logged out") is open until its tap, until what it is about is over (`endedAt`:
//! the browser is signed in again, the automation makes tickets again) or a day after its newest message; the same one
//! line sent again while it is open joins it as a reminder.
//!
//! Worked out per request from the message list and the wait records: both are capped (500 sent messages within 30
//! days plus 200 held; open records plus a week of closed ones), so one pass over them is cheap. The ticket and board
//! lookups behind it read files, so it runs off the async runtime, looks each one up once per pass, and does them only
//! for the rows it shows.

use std::cell::RefCell;
use std::collections::HashMap;

use ckanban_core::time::{iso, parse_date};
use serde_json::{Map, Value, json};

use super::messages::{Msg, held, items};
use super::waits::{self, Rec, is_open, ro, rs};

/// How long the Alerts page lists alerts that stopped waiting.
pub const HANDLED_KEEP_MS: f64 = 7.0 * 24.0 * 3_600_000.0;
/// At most this many handled rows.
pub const HANDLED_MAX: usize = 50;
/// A practice alert nobody tapped ends on its own after a day.
pub const PRACTICE_END_MS: f64 = 24.0 * 3_600_000.0;
/// An alert about no ticket nobody tapped ends a day after its newest message.
pub const TICKETLESS_END_MS: f64 = 24.0 * 3_600_000.0;

/// The Alerts page: `{open, waiting, handled}`.
#[derive(Clone, Debug, Default)]
pub struct Alerts {
    pub open: usize,
    pub waiting: Vec<Value>,
    pub handled: Vec<Value>,
}

impl Alerts {
    pub fn to_json(&self) -> Value {
        json!({ "open": self.open, "waiting": self.waiting, "handled": self.handled })
    }
}

/// The messages that can be part of an alert (urgent, reminder, practice), never held: what the store hands over.
pub fn is_alert_part(m: &Msg) -> bool {
    !held(m) && (practice(m) || matches!(rs(m, "level"), "urgent" | "reminder"))
}

fn practice(m: &Msg) -> bool {
    crate::runs::js::truthy(m.get("practice"))
}

fn at_ms(m: &Msg) -> f64 {
    parse_date(rs(m, "at")).unwrap_or(f64::NAN)
}

fn item_key(i: &Value) -> Option<&str> {
    i.get("key").and_then(Value::as_str).filter(|k| !k.is_empty())
}

fn istr<'a>(i: &'a Value, k: &str) -> &'a str {
    i.get(k).and_then(Value::as_str).unwrap_or("")
}

/// One alert: its urgent message(s) and the reminders that went out for it, oldest first.
struct Group<'a> {
    msgs: Vec<&'a Msg>,
    /// The newest urgent (or practice) message: its one line, items and time.
    alert: &'a Msg,
    /// The wait records it was sent for (their current keys), when all of its items have one.
    recs: Vec<String>,
    practice: bool,
    /// An urgent alert about no ticket (no items): it ends by its tap or by time.
    ticketless: bool,
    reminders: usize,
}

/// Where an alert stands.
#[derive(Clone, Debug, PartialEq)]
enum State {
    Open,
    /// How and when it stopped waiting (`at` None: not known, the alert's last message time is used).
    Settled(&'static str, Option<f64>),
}

/// The wait records by base key (the part before `#`), for `record_for_message`.
struct Records<'a> {
    by_base: HashMap<&'a str, Vec<&'a Rec>>,
}

impl<'a> Records<'a> {
    fn new(recs: &'a [Rec]) -> Self {
        let mut by_base: HashMap<&'a str, Vec<&'a Rec>> = HashMap::new();
        for r in recs {
            by_base.entry(rs(r, "key").split('#').next().unwrap_or("")).or_default().push(r);
        }
        Records { by_base }
    }

    /// The record an item of this message meant.
    fn of(&self, key: &str, m: &Msg) -> Option<&'a Rec> {
        let list = self.by_base.get(key.split('#').next().unwrap_or(""))?;
        waits::record_for_message(list.iter().copied(), key, rs(m, "id"), rs(m, "at"))
    }

    /// The records of every item of a message, when each item has one.
    fn all_of(&self, m: &Msg) -> Vec<String> {
        let keys: Vec<&str> = items(m).iter().filter_map(item_key).collect();
        if keys.is_empty() || keys.len() != items(m).len() {
            return Vec::new();
        }
        let mut out: Vec<String> = Vec::new();
        for k in keys {
            let Some(r) = self.of(k, m) else { return Vec::new() };
            let rk = rs(r, "key").to_string();
            if !out.contains(&rk) {
                out.push(rk);
            }
        }
        out.sort();
        out
    }
}

/// Urgent messages and their reminders, grouped into alerts; `newest` is the store's newest-first list.
fn groups<'a>(newest: &'a [Msg], recs: &Records) -> Vec<Group<'a>> {
    let mut out: Vec<Group<'a>> = Vec::new();
    for m in newest.iter().rev().filter(|m| is_alert_part(m)) {
        if practice(m) {
            // A practice reminder ("Reminder: Practice alert...") joins the practice alert before it.
            if rs(m, "oneLine").starts_with("Reminder:") {
                if let Some(g) = out.iter_mut().rev().find(|g| g.practice) {
                    g.msgs.push(m);
                    g.reminders += 1;
                }
                continue;
            }
            out.push(Group { msgs: vec![m], alert: m, recs: Vec::new(), practice: true, ticketless: false, reminders: 0 });
            continue;
        }
        if rs(m, "level") == "urgent" && items(m).is_empty() {
            // About no ticket: the same line while the last such alert still waits reminds it.
            let at = at_ms(m);
            let line = rs(m, "oneLine");
            if let Some(g) = out.iter_mut().rev().find(|g| g.ticketless && rs(g.alert, "oneLine") == line)
                && ticketless_open_at(g, at)
            {
                g.msgs.push(m);
                g.reminders += 1;
                continue;
            }
            out.push(Group { msgs: vec![m], alert: m, recs: Vec::new(), practice: false, ticketless: true, reminders: 0 });
            continue;
        }
        let mine = recs.all_of(m);
        if rs(m, "level") == "urgent" {
            // Sent again for the same wait records: the same alert.
            if !mine.is_empty()
                && let Some(g) = out.iter_mut().rev().find(|g| !g.practice && g.recs == mine)
            {
                g.msgs.push(m);
                g.alert = m;
                continue;
            }
            out.push(Group { msgs: vec![m], alert: m, recs: mine, practice: false, ticketless: false, reminders: 0 });
            continue;
        }
        // A reminder: the alert sent for one of its records, else the newest earlier alert about one of its keys.
        let keys: Vec<&str> = items(m).iter().filter_map(item_key).collect();
        let by_rec = out.iter().rposition(|g| !g.practice && !g.ticketless && g.recs.iter().any(|r| mine.contains(r)));
        let by_key = || out.iter().rposition(|g| !g.practice && !g.ticketless && items(g.alert).iter().filter_map(item_key).any(|k| keys.contains(&k)) && !(at_ms(g.msgs[0]) > at_ms(m)));
        if let Some(i) = by_rec.or_else(by_key) {
            out[i].msgs.push(m);
            out[i].reminders += 1;
        }
    }
    out
}

/// The first Stop reminders or Not urgent tapped on any of the alert's messages.
fn tap(g: &Group) -> Option<(&'static str, f64)> {
    g.msgs
        .iter()
        .filter_map(|m| m.get("tapped"))
        .filter_map(|t| {
            let how = match t.get("how").and_then(Value::as_str) {
                Some("got-it") => "got-it",
                Some("not-urgent") => "not-urgent",
                _ => return None,
            };
            Some((how, t.get("at").and_then(Value::as_str).and_then(parse_date).unwrap_or(f64::NAN)))
        })
        .min_by(|a, b| a.1.total_cmp(&b.1))
}

/// How and when an alert about no ticket stopped waiting before its day was over: the tap, or what it is about ended.
fn ticketless_end(g: &Group) -> Option<(&'static str, f64)> {
    let ended = g.msgs.iter().filter_map(|m| ro(m, "endedAt").and_then(parse_date)).min_by(f64::total_cmp).map(|at| ("stopped", at));
    tap(g).into_iter().chain(ended).min_by(|a, b| a.1.total_cmp(&b.1))
}

/// Whether an alert about no ticket still waited at `at`: not ended by then, and within a day of its newest message.
fn ticketless_open_at(g: &Group, at: f64) -> bool {
    let ended = ticketless_end(g).is_some_and(|(_, t)| !(t > at));
    !ended && at < at_ms(g.msgs[g.msgs.len() - 1]) + TICKETLESS_END_MS
}

/// One ticket of a real alert: open, or how and when it stopped waiting.
fn ticket_state(rec: Option<&Rec>, exists: bool, alert_at: &str) -> State {
    let closed_at = |r: &Rec| ro(r, "closedAt").and_then(parse_date);
    if let Some(r) = rec
        && ro(r, "closedWhy") == Some("deleted")
    {
        return State::Settled("removed", closed_at(r));
    }
    if !exists {
        return State::Settled("removed", rec.and_then(closed_at));
    }
    // No record: it closed more than a week ago (closed records are kept a week), or never existed.
    let Some(r) = rec else { return State::Settled("stopped", None) };
    if !is_open(r) {
        return State::Settled(if ro(r, "closedWhy") == Some("opened") { "opened" } else { "stopped" }, closed_at(r));
    }
    if let Some(o) = waits::opened_after(r, alert_at) {
        return State::Settled("opened", parse_date(o));
    }
    State::Open
}

/// The distinct tickets of a message's items, last item of each kept.
fn tickets(m: &Msg) -> Vec<&Value> {
    let mut seen: Vec<(String, &Value)> = Vec::new();
    for it in items(m) {
        let k = format!("{}/{}", istr(it, "board"), istr(it, "ticketId"));
        match seen.iter_mut().find(|(x, _)| *x == k) {
            Some(e) => e.1 = it,
            None => seen.push((k, it)),
        }
    }
    seen.into_iter().map(|(_, v)| v).collect()
}

fn state_of(g: &Group, recs: &Records, newer_practice_at: Option<f64>, now: f64, exists: &dyn Fn(&str, &str) -> bool) -> State {
    let tapped = tap(g);
    if g.practice {
        if let Some((how, at)) = tapped {
            return State::Settled(how, Some(at));
        }
        if let Some(at) = newer_practice_at {
            return State::Settled("expired", Some(at));
        }
        let end = at_ms(g.msgs[0]) + PRACTICE_END_MS;
        return if end <= now { State::Settled("expired", Some(end)) } else { State::Open };
    }
    if g.ticketless {
        if let Some((how, at)) = ticketless_end(g) {
            return State::Settled(how, Some(at));
        }
        let end = at_ms(g.msgs[g.msgs.len() - 1]) + TICKETLESS_END_MS;
        return if end <= now { State::Settled("expired", Some(end)) } else { State::Open };
    }
    let alert_at = rs(g.alert, "at");
    let mut settled: Vec<(&'static str, Option<f64>)> = Vec::new();
    let mut open = false;
    for it in tickets(g.alert) {
        let rec = item_key(it).and_then(|k| recs.of(k, g.alert));
        match ticket_state(rec, exists(istr(it, "board"), istr(it, "ticketId")), alert_at) {
            State::Open => open = true,
            State::Settled(how, at) => settled.push((how, at)),
        }
    }
    let last = at_ms(g.msgs[g.msgs.len() - 1]);
    // When every ticket had stopped waiting: the last of them.
    let all = if open { None } else { settled.iter().map(|(h, a)| (*h, a.unwrap_or(last))).max_by(|a, b| a.1.total_cmp(&b.1)) };
    match (tapped, all) {
        (Some((how, at)), Some((h2, a2))) => {
            if at <= a2 {
                State::Settled(how, Some(at))
            } else {
                State::Settled(h2, Some(a2))
            }
        }
        (Some((how, at)), None) => State::Settled(how, Some(at)),
        (None, Some((how, at))) => State::Settled(how, Some(at)),
        (None, None) if settled.is_empty() && !open => State::Settled("stopped", None),
        (None, None) => State::Open,
    }
}

/// What the page shows of an alert's ticket: (key, board, boardName, ticketId, title); all null for a practice
/// alert or one about several tickets.
fn about(g: &Group, title: &dyn Fn(&str, &str) -> Option<String>, board_name: &dyn Fn(&str) -> String) -> (usize, [Value; 5]) {
    let list = tickets(g.alert);
    if g.practice || list.len() != 1 {
        return (if g.practice { 0 } else { list.len() }, [Value::Null, Value::Null, Value::Null, Value::Null, Value::Null]);
    }
    (1, about_one(list[0], title, board_name))
}

/// One ticket of an alert: (key, board, boardName, ticketId, title).
fn about_one(it: &Value, title: &dyn Fn(&str, &str) -> Option<String>, board_name: &dyn Fn(&str) -> String) -> [Value; 5] {
    let (b, t) = (istr(it, "board"), istr(it, "ticketId"));
    let name = Some(board_name(b)).filter(|n| !n.is_empty()).unwrap_or_else(|| istr(it, "boardName").to_string());
    let ttl = title(b, t).unwrap_or_else(|| istr(it, "title").to_string());
    let key = item_key(it).map(|k| Value::String(k.to_string())).unwrap_or(Value::Null);
    [key, b.into(), name.into(), t.into(), ttl.into()]
}

/// The Alerts page. `newest`: the store's messages newest first (only the alert parts matter); `recs`: every wait
/// record; `title`: a ticket's title when it still exists; `board_name`: a board's name.
pub fn compute(newest: &[Msg], recs: &[Rec], now: f64, title: &dyn Fn(&str, &str) -> Option<String>, board_name: &dyn Fn(&str) -> String) -> Alerts {
    pass(newest, recs, now, title, board_name, true)
}

/// Only the number of open alerts (`open`; no rows, no board names): the bell.
pub fn count(newest: &[Msg], recs: &[Rec], now: f64, title: &dyn Fn(&str, &str) -> Option<String>) -> usize {
    pass(newest, recs, now, title, &|_: &str| String::new(), false).open
}

fn pass(newest: &[Msg], recs: &[Rec], now: f64, title: &dyn Fn(&str, &str) -> Option<String>, board_name: &dyn Fn(&str) -> String, rows: bool) -> Alerts {
    // Each ticket and board is looked up once per pass (both read files).
    let titles: RefCell<HashMap<(String, String), Option<String>>> = RefCell::new(HashMap::new());
    let title = |b: &str, t: &str| -> Option<String> {
        let k = (b.to_string(), t.to_string());
        if let Some(v) = titles.borrow().get(&k) {
            return v.clone();
        }
        let v = title(b, t);
        titles.borrow_mut().insert(k, v.clone());
        v
    };
    let names: RefCell<HashMap<String, String>> = RefCell::new(HashMap::new());
    let board_name = |b: &str| -> String {
        if let Some(v) = names.borrow().get(b) {
            return v.clone();
        }
        let v = board_name(b);
        names.borrow_mut().insert(b.to_string(), v.clone());
        v
    };
    let records = Records::new(recs);
    let gs = groups(newest, &records);
    let exists = |b: &str, t: &str| title(b, t).is_some();
    let mut out = Alerts::default();
    let mut handled: Vec<(f64, Value)> = Vec::new();
    let cut = now - HANDLED_KEEP_MS;
    for (i, g) in gs.iter().enumerate() {
        let newer_practice = if g.practice { gs[i + 1..].iter().find(|x| x.practice).map(|x| at_ms(x.msgs[0])) } else { None };
        let state = state_of(g, &records, newer_practice, now, &exists);
        let newest_msg = g.msgs[g.msgs.len() - 1];
        match state {
            State::Open => {
                out.open += 1;
                if !rows {
                    continue;
                }
                let (n, [key, board, bname, ticket, ttl]) = about(g, &title, &board_name);
                let mut row = Map::new();
                row.insert("id".into(), newest_msg.get("id").cloned().unwrap_or(Value::Null));
                row.insert("firstId".into(), g.msgs[0].get("id").cloned().unwrap_or(Value::Null));
                row.insert("key".into(), key);
                row.insert("at".into(), g.msgs[0].get("at").cloned().unwrap_or(Value::Null));
                row.insert("lastAt".into(), newest_msg.get("at").cloned().unwrap_or(Value::Null));
                row.insert("oneLine".into(), g.alert.get("oneLine").cloned().unwrap_or(Value::Null));
                row.insert("board".into(), board);
                row.insert("boardName".into(), bname);
                row.insert("ticketId".into(), ticket);
                row.insert("title".into(), ttl);
                row.insert("reminders".into(), g.reminders.into());
                row.insert("tickets".into(), n.into());
                if n > 1 {
                    // About several tickets: the ones still waiting, each with its key (the Inbox shows one card per ticket).
                    let each = tickets(g.alert).into_iter().filter(|it| {
                        let rec = item_key(it).and_then(|k| records.of(k, g.alert));
                        ticket_state(rec, exists(istr(it, "board"), istr(it, "ticketId")), rs(g.alert, "at")) == State::Open
                    });
                    let each = each.map(|it| about_one(it, &title, &board_name)).map(|[key, board, name, id, title]| {
                        json!({ "key": key, "board": board, "boardName": name, "ticketId": id, "title": title })
                    });
                    row.insert("each".into(), each.collect());
                }
                if g.practice {
                    row.insert("practice".into(), true.into());
                }
                if let Some(by) = g.alert.get("by") {
                    row.insert("by".into(), by.clone());
                }
                // A sign-in alert: its browser, for the card's Sign in and I'm signed in.
                if let Some(s) = g.alert.get("signIn").filter(|s| s.is_object()) {
                    row.insert("signIn".into(), s.clone());
                }
                if let Some(a) = g.alert.get("automation").filter(|a| a.is_object()) {
                    row.insert("automation".into(), a.clone());
                }
                out.waiting.push(Value::Object(row));
            }
            State::Settled(how, at) => {
                let at = at.filter(|a| a.is_finite()).unwrap_or_else(|| at_ms(newest_msg));
                if !rows || !(at >= cut) {
                    continue;
                }
                let (_, [key, board, bname, ticket, ttl]) = about(g, &title, &board_name);
                let mut row = Map::new();
                row.insert("id".into(), newest_msg.get("id").cloned().unwrap_or(Value::Null));
                row.insert("key".into(), key);
                row.insert("oneLine".into(), g.alert.get("oneLine").cloned().unwrap_or(Value::Null));
                row.insert("board".into(), board);
                row.insert("boardName".into(), bname);
                row.insert("ticketId".into(), ticket);
                row.insert("title".into(), ttl);
                row.insert("how".into(), how.into());
                row.insert("at".into(), iso(at).into());
                if g.practice {
                    row.insert("practice".into(), true.into());
                }
                handled.push((at, Value::Object(row)));
            }
        }
    }
    // Waiting: newest alert first.
    out.waiting.reverse();
    handled.sort_by(|a, b| b.0.total_cmp(&a.0));
    out.handled = handled.into_iter().take(HANDLED_MAX).map(|(_, v)| v).collect();
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const T0: &str = "2026-12-06T08:00:00.000Z";

    fn t(min: i64) -> String {
        iso(parse_date(T0).unwrap() + min as f64 * 60_000.0)
    }

    fn item(board: &str, ticket: &str, identity: &str) -> Value {
        json!({ "key": format!("{board}/{ticket}|{identity}"), "board": board, "boardName": "B", "ticketId": ticket, "title": format!("T {ticket}"), "question": "" })
    }

    fn msg(id: &str, level: &str, at_min: i64, items: Vec<Value>) -> Msg {
        json!({ "id": id, "at": t(at_min), "level": level, "oneLine": format!("line {id}"), "text": "", "why": null, "items": items, "sends": [], "readAt": null })
            .as_object()
            .unwrap()
            .clone()
    }

    fn rec(key: &str, message: &str, reminders: &[&str]) -> Rec {
        let (base, identity) = key.split_once('|').unwrap();
        let (board, ticket) = base.split_once('/').unwrap();
        let steps: Vec<Value> = reminders.iter().map(|m| json!({ "channel": "push", "dueAt": T0, "sentAt": T0, "messageId": m })).collect();
        json!({ "key": key, "board": board, "ticketId": ticket, "kind": identity, "queuedAt": t(-5), "since": t(-5), "messageId": message, "reminders": steps, "closedAt": null, "openedAt": null })
            .as_object()
            .unwrap()
            .clone()
    }

    fn set(r: &mut Rec, k: &str, v: Value) {
        r.insert(k.into(), v);
    }

    fn run(msgs: Vec<Msg>, recs: Vec<Rec>, now_min: i64, gone: &[&str]) -> Alerts {
        let newest: Vec<Msg> = msgs.into_iter().rev().collect();
        let title = |_b: &str, t: &str| (!gone.contains(&t)).then(|| format!("Now {t}"));
        compute(&newest, &recs, parse_date(&t(now_min)).unwrap(), &title, &|b: &str| format!("Board {b}"))
    }

    #[test]
    fn reminders_fold_into_their_alert_and_summaries_never_count() {
        let a = item("p", "t1", "reply");
        let msgs = vec![
            msg("m1", "urgent", 0, vec![a.clone()]),
            msg("s1", "summary", 1, vec![a.clone()]),
            msg("m2", "reminder", 10, vec![a.clone()]),
            msg("m3", "reminder", 20, vec![a.clone()]),
            msg("d1", "direct", 21, vec![item("p", "t2", "review")]),
        ];
        let out = run(msgs, vec![rec("p/t1|reply", "m1", &["m1", "m2", "m3"])], 30, &[]);
        assert_eq!(out.open, 1);
        let c = &out.waiting[0];
        assert_eq!(c["id"], "m3");
        assert_eq!(c["firstId"], "m1");
        assert_eq!(c["key"], "p/t1|reply");
        assert_eq!(c["at"], t(0));
        assert_eq!(c["lastAt"], t(20));
        assert_eq!(c["oneLine"], "line m1");
        assert_eq!(c["reminders"], 2);
        assert_eq!(c["tickets"], 1);
        assert_eq!(c["title"], "Now t1");
        assert_eq!(c["boardName"], "Board p");
        assert!(c.get("practice").is_none());
        assert!(out.handled.is_empty());
    }

    #[test]
    fn a_reminder_without_its_record_folds_by_key() {
        let a = item("p", "t1", "reply");
        let out = run(vec![msg("m1", "urgent", 0, vec![a.clone()]), msg("m2", "reminder", 10, vec![a])], Vec::new(), 30, &[]);
        // No record: it closed long ago, so the alert isn't open, and it is older than a week only by its time.
        assert_eq!(out.open, 0);
        assert_eq!(out.handled.len(), 1);
        assert_eq!(out.handled[0]["id"], "m2");
        assert_eq!(out.handled[0]["how"], "stopped");
    }

    #[test]
    fn the_same_wait_alerted_again_is_one_alert() {
        let a = item("p", "t1", "reply");
        let msgs = vec![msg("m1", "urgent", 0, vec![a.clone()]), msg("m2", "urgent", 60, vec![a.clone()])];
        let out = run(msgs, vec![rec("p/t1|reply", "m2", &["m2"])], 70, &[]);
        assert_eq!(out.open, 1);
        assert_eq!(out.waiting[0]["firstId"], "m1");
        assert_eq!(out.waiting[0]["oneLine"], "line m2");
    }

    #[test]
    fn the_open_rule_and_how_each_alert_stopped() {
        let ids = ["got", "calm", "opened", "openedLater", "answered", "deleted", "gone", "open"];
        let mut msgs = Vec::new();
        let mut recs = Vec::new();
        for (i, id) in ids.iter().enumerate() {
            let it = item("p", id, "reply");
            let mut m = msg(&format!("m_{id}"), "urgent", i as i64, vec![it]);
            if *id == "got" {
                set(&mut m, "tapped", json!({ "how": "got-it", "at": t(30) }));
            }
            if *id == "calm" {
                set(&mut m, "tapped", json!({ "how": "not-urgent", "at": t(31) }));
            }
            msgs.push(m);
            let mut r = rec(&format!("p/{id}|reply"), &format!("m_{id}"), &[]);
            match *id {
                "opened" => {
                    set(&mut r, "closedAt", t(40).into());
                    set(&mut r, "closedWhy", "opened".into());
                }
                "openedLater" => set(&mut r, "openedAt", t(41).into()),
                "answered" => {
                    set(&mut r, "closedAt", t(42).into());
                    set(&mut r, "closedWhy", "answered".into());
                }
                "deleted" => {
                    set(&mut r, "closedAt", t(43).into());
                    set(&mut r, "closedWhy", "deleted".into());
                }
                _ => {}
            }
            recs.push(r);
        }
        let out = run(msgs, recs, 60, &["gone"]);
        assert_eq!(out.open, 1);
        assert_eq!(out.waiting[0]["ticketId"], "open");
        let how: Vec<(String, String)> = out.handled.iter().map(|h| (h["ticketId"].as_str().unwrap().to_string(), h["how"].as_str().unwrap().to_string())).collect();
        // Newest first; a ticket gone with no known time sorts by its alert's time.
        assert_eq!(
            how,
            [("deleted", "removed"), ("answered", "stopped"), ("openedLater", "opened"), ("opened", "opened"), ("calm", "not-urgent"), ("got", "got-it"), ("gone", "removed")]
                .map(|(a, b)| (a.to_string(), b.to_string()))
        );
        assert_eq!(out.handled[2]["at"], t(41));
    }

    #[test]
    fn opened_before_the_newest_alert_still_waits() {
        let a = item("p", "t1", "reply");
        let mut r = rec("p/t1|reply", "m1", &[]);
        set(&mut r, "openedAt", t(-1).into());
        let out = run(vec![msg("m1", "urgent", 0, vec![a])], vec![r], 10, &[]);
        assert_eq!(out.open, 1);
    }

    #[test]
    fn several_tickets_are_one_alert_open_while_any_waits() {
        let (a, b) = (item("p", "t1", "reply"), item("q", "t2", "review"));
        let mut r1 = rec("p/t1|reply", "m1", &[]);
        let r2 = rec("q/t2|review", "m1", &[]);
        set(&mut r1, "closedAt", t(5).into());
        set(&mut r1, "closedWhy", "answered".into());
        let out = run(vec![msg("m1", "urgent", 0, vec![a.clone(), b.clone()])], vec![r1.clone(), r2.clone()], 10, &[]);
        assert_eq!(out.open, 1);
        let c = &out.waiting[0];
        assert_eq!(c["tickets"], 2);
        assert!(c["board"].is_null() && c["ticketId"].is_null() && c["title"].is_null() && c["key"].is_null());
        // Only the one that still waits is named.
        assert_eq!(c["each"].as_array().unwrap().iter().map(|x| [x["key"].clone(), x["board"].clone(), x["ticketId"].clone()]).collect::<Vec<_>>(), [[json!("q/t2|review"), json!("q"), json!("t2")]]);
        // Both stopped: handled at the later one, how it stopped.
        let mut r2 = r2;
        set(&mut r2, "closedAt", t(8).into());
        set(&mut r2, "closedWhy", "opened".into());
        let out = run(vec![msg("m1", "urgent", 0, vec![a, b])], vec![r1, r2], 10, &[]);
        assert_eq!(out.open, 0);
        assert_eq!(out.handled[0]["how"], "opened");
        assert_eq!(out.handled[0]["at"], t(8));
    }

    #[test]
    fn practice_alerts_count_until_tapped_a_newer_one_or_a_day() {
        let mut p1 = msg("p1", "test", 0, vec![]);
        set(&mut p1, "practice", true.into());
        let mut p1r = msg("p1r", "test", 1, vec![]);
        set(&mut p1r, "practice", true.into());
        set(&mut p1r, "oneLine", "Reminder: Practice alert".into());
        let out = run(vec![p1.clone(), p1r.clone()], Vec::new(), 2, &[]);
        assert_eq!(out.open, 1);
        assert_eq!(out.waiting[0]["practice"], true);
        assert_eq!(out.waiting[0]["reminders"], 1);
        assert_eq!(out.waiting[0]["tickets"], 0);
        assert_eq!(out.waiting[0]["id"], "p1r");
        // Tapped on the reminder: handled.
        let mut tapped = p1r.clone();
        set(&mut tapped, "tapped", json!({ "how": "got-it", "at": t(2) }));
        let out = run(vec![p1.clone(), tapped], Vec::new(), 3, &[]);
        assert_eq!((out.open, out.handled[0]["how"].clone(), out.handled[0]["practice"].clone()), (0, json!("got-it"), json!(true)));
        // A newer practice alert ends the older one; a day ends it too.
        let mut p2 = msg("p2", "test", 5, vec![]);
        set(&mut p2, "practice", true.into());
        let out = run(vec![p1.clone(), p2], Vec::new(), 6, &[]);
        assert_eq!(out.open, 1);
        assert_eq!(out.waiting[0]["id"], "p2");
        assert_eq!(out.handled[0]["how"], "expired");
        let out = run(vec![p1], Vec::new(), 25 * 60, &[]);
        assert_eq!((out.open, out.handled[0]["how"].clone()), (0, json!("expired")));
    }

    #[test]
    fn an_alert_about_no_ticket_counts_folds_repeats_and_expires_a_day_after_its_last_message() {
        let a = msg("b1", "urgent", 0, vec![]);
        let again = msg("b2", "urgent", 60, vec![]);
        let other = msg("o1", "urgent", 61, vec![]);
        let mut other = other;
        set(&mut other, "oneLine", "something else".into());
        let mut a2 = again.clone();
        set(&mut a2, "oneLine", "line b1".into());
        let out = run(vec![a.clone(), a2.clone(), other.clone()], Vec::new(), 62, &[]);
        assert_eq!(out.open, 2);
        let card = out.waiting.iter().find(|c| c["firstId"] == "b1").unwrap();
        assert_eq!((card["id"].clone(), card["reminders"].clone(), card["tickets"].clone()), (json!("b2"), json!(1), json!(0)));
        assert!(card["board"].is_null() && card["boardName"].is_null() && card["ticketId"].is_null() && card["title"].is_null() && card["key"].is_null());
        assert!(out.handled.is_empty());
        // A day after its newest message (b2 at 60 min), not its first: still open at 24h + 30 min.
        assert_eq!(run(vec![a.clone(), a2.clone()], Vec::new(), 24 * 60 + 30, &[]).open, 1);
        let out = run(vec![a.clone(), a2.clone()], Vec::new(), 25 * 60 + 1, &[]);
        assert_eq!(out.open, 0);
        assert_eq!((out.handled[0]["how"].clone(), out.handled[0]["at"].clone()), (json!("expired"), json!(t(25 * 60))));
        // After it expired, the same line is a new alert.
        let mut late = msg("b3", "urgent", 26 * 60, vec![]);
        set(&mut late, "oneLine", "line b1".into());
        let out = run(vec![a.clone(), a2.clone(), late.clone()], Vec::new(), 26 * 60 + 1, &[]);
        assert_eq!((out.open, out.waiting[0]["firstId"].clone(), out.handled.len()), (1, json!("b3"), 1));
        // Stop reminders ends it; the same line after the tap is a new alert.
        let mut tapped = a.clone();
        set(&mut tapped, "tapped", json!({ "how": "got-it", "at": t(10) }));
        let out = run(vec![tapped.clone()], Vec::new(), 20, &[]);
        assert_eq!((out.open, out.handled[0]["how"].clone()), (0, json!("got-it")));
        let out = run(vec![tapped, a2], Vec::new(), 70, &[]);
        assert_eq!((out.open, out.waiting[0]["firstId"].clone(), out.waiting[0]["reminders"].clone()), (1, json!("b2"), json!(0)));
    }

    #[test]
    fn the_count_alone_matches_the_page() {
        let a = item("p", "t1", "reply");
        let msgs = vec![msg("m1", "urgent", 0, vec![a.clone()]), msg("b1", "urgent", 1, vec![]), msg("m2", "urgent", 2, vec![item("p", "t9", "reply")])];
        let recs = vec![rec("p/t1|reply", "m1", &[]), rec("p/t9|reply", "m2", &[])];
        let newest: Vec<Msg> = msgs.into_iter().rev().collect();
        let title = |_b: &str, t: &str| (t != "t9").then(|| format!("Now {t}"));
        let now = parse_date(&t(5)).unwrap();
        let page = compute(&newest, &recs, now, &title, &|b: &str| b.to_string());
        assert_eq!(page.open, 2);
        assert_eq!(count(&newest, &recs, now, &title), 2);
    }

    #[test]
    fn each_ticket_and_board_is_looked_up_once_per_pass() {
        let a = item("p", "t1", "reply");
        let msgs = vec![msg("m1", "urgent", 0, vec![a.clone()]), msg("m2", "reminder", 1, vec![a.clone()]), msg("m3", "urgent", 2, vec![item("p", "t2", "reply")])];
        let recs = vec![rec("p/t1|reply", "m1", &["m2"]), rec("p/t2|reply", "m3", &[])];
        let newest: Vec<Msg> = msgs.into_iter().rev().collect();
        let (tn, bn) = (std::cell::Cell::new(0), std::cell::Cell::new(0));
        let title = |_b: &str, t: &str| {
            tn.set(tn.get() + 1);
            Some(t.to_string())
        };
        let name = |b: &str| {
            bn.set(bn.get() + 1);
            b.to_string()
        };
        let out = compute(&newest, &recs, parse_date(&t(5)).unwrap(), &title, &name);
        assert_eq!(out.open, 2);
        assert_eq!((tn.get(), bn.get()), (2, 1));
    }

    #[test]
    fn summary_taps_open_their_board() {
        use super::super::core::tap_page;
        let one = msg("s1", "summary", 0, vec![item("p", "t1", "reply"), item("p", "t2", "review")]);
        assert_eq!(tap_page(&one).as_deref(), Some("#/p"));
        let mut two = msg("s2", "digest", 0, vec![item("p", "t1", "reply")]);
        set(&mut two, "summary", json!({ "new": [item("q", "t3", "review")], "still": [], "checkins": [] }));
        assert_eq!(tap_page(&two).as_deref(), Some("#/"));
        assert_eq!(tap_page(&msg("s3", "summary", 0, vec![])).as_deref(), Some("#/"));
        assert_eq!(tap_page(&msg("u1", "urgent", 0, vec![item("p", "t1", "reply")])), None);
    }

    #[test]
    fn held_rows_tests_and_old_handled_alerts_stay_off_the_page() {
        let a = item("p", "t1", "reply");
        let mut h = msg("h1", "urgent", 0, vec![a.clone()]);
        set(&mut h, "held", true.into());
        let test = msg("x1", "test", 0, vec![]);
        let mut r = rec("p/t1|reply", "old", &[]);
        set(&mut r, "closedAt", t(1).into());
        set(&mut r, "closedWhy", "answered".into());
        let old = msg("old", "urgent", 0, vec![a]);
        let out = run(vec![h, test, old], vec![r], 8 * 24 * 60, &[]);
        assert_eq!(out.open, 0);
        assert!(out.handled.is_empty());
    }

    /// A ticket's own urgent notify with the helper off: a `message` record told "direct", its key on the item.
    fn helper_off_notify(name: &str) -> (waits::WaitStore, std::path::PathBuf, Msg, String) {
        let dir = std::env::temp_dir().join(format!("alerts-notify-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let now = parse_date(&t(0)).unwrap();
        let clock = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(now as u64));
        let c = clock.clone();
        let mut w = waits::WaitStore::new(&dir, std::sync::Arc::new(move || c.load(std::sync::atomic::Ordering::SeqCst) as f64));
        let label = "Please log in to the dashboard.";
        let nw = waits::NewWait {
            board: "p".into(),
            ticket_id: "t1".into(),
            kind: "message".into(),
            identity: waits::wait_identity("message", Some(label)),
            question: label.into(),
            label: label.into(),
            since: t(0),
            urgent: true,
            why: None,
        };
        let key = rs(&w.add(&nw, false, Some("direct")), "key").to_string();
        let mut it = item("p", "t1", "x");
        it["key"] = key.clone().into();
        let m = msg("n1", "urgent", 0, vec![it]);
        w.update(&key, vec![("messageId", "n1".into())]);
        clock.fetch_add(5 * 60_000, std::sync::atomic::Ordering::SeqCst);
        (w, dir, m, key)
    }

    #[test]
    fn an_urgent_notify_with_the_helper_off_waits_until_its_ticket_is_opened() {
        let (mut w, dir, m, key) = helper_off_notify("opened");
        let r = w.get(&key).unwrap().clone();
        assert!(is_open(&r) && ro(&r, "fallbackAt").is_none() && ro(&r, "digestAt").is_none());
        let out = run(vec![m.clone()], w.all_values().into_iter().filter_map(|v| v.as_object().cloned()).collect(), 5, &[]);
        assert_eq!(out.open, 1);
        assert_eq!(out.waiting[0]["key"], key.as_str());
        w.opened("p", "t1");
        let out = run(vec![m], w.all_values().into_iter().filter_map(|v| v.as_object().cloned()).collect(), 6, &[]);
        assert_eq!(out.open, 0);
        assert_eq!(out.handled[0]["how"], "opened");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_urgent_notify_with_the_helper_off_ends_removed_when_its_ticket_is_deleted() {
        let (mut w, dir, m, key) = helper_off_notify("deleted");
        w.close(&[key], "deleted");
        let out = run(vec![m], w.all_values().into_iter().filter_map(|v| v.as_object().cloned()).collect(), 6, &["t1"]);
        assert_eq!(out.open, 0);
        assert_eq!(out.handled[0]["how"], "removed");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
