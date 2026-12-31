//! What each side sees: `ShareView` for the user, `ShareMe` and `ShareTicket` for a colleague. `TICKET_FIELDS` is the
//! one place that says which parts of a ticket leave the board; a new field stays here until it is added.

use std::sync::Arc;

use ckanban_board::index::family;
use ckanban_board::team::memory::personal_id;
use ckanban_board::team::people::label;
use ckanban_core::time::now_ms;
use serde_json::{Map, Value, json};

use super::store::{Person, Share, State};
use super::{Shares, Visitor};
use crate::board_mode::BoardMode;

/// The parts of a `TicketView` a colleague gets. Not here on purpose: paths on this Mac, session ids and the command to
/// resume, browsers, sign-ins and devices, names of other tickets (branched from, automations, same files), messages
/// ready for other people (`sendCards`), and the user's own settings (pins, snoozes, tracking).
const TICKET_FIELDS: &[&str] = &[
    "id", "title", "body", "status", "mode", "interviewed", "sessionStarted", "freshSession", "refineStarted", "order", "createdAt", "updatedAt", "doneAt",
    "kind", "main", "tool", "partOf", "partOfVia", "parentId", "planKey", "proposedAs", "dependsOn", "waitsForStart", "showOnBoard", "tags",
    "running", "holdsSlot", "ticketPaused", "outcome", "error", "notice", "lastActivity", "lastActivityAt", "lastRunAt", "runStartedAt", "runEndedAt", "runCount", "waitingOn",
    "runNote", "runNoteAt", "runPlan", "runPlanHistory", "runTools", "finishTime", "stalled", "limit", "interrupted", "slotWait", "queued", "outsideIn",
    "provider", "conversationProvider", "handoffPending", "model", "lastModel", "effort", "ultracode", "teammate", "teammateAt", "waitsForAi", "desk", "guestTurns", "guests",
    "branch", "prUrl", "prs", "pr", "changeSize", "review", "tryIt", "tryIts", "ideas", "ideaCards", "doneChecks", "verdict", "statusAt", "results", "boardNotes",
    "familyWorking", "stepsRunning", "familyCard", "mainTicket", "plan", "userWait", "followUp", "followUpLog", "followUpRun", "followUpStopped",
    "session", "attention", "huddleBusy", "huddleLine", "autoHuddle", "links", "shareLinks", "costUsd", "planUsed",
    "closedForms", "cardWrite", "teammateCards", "squadCards", "scheduleDeleteCards", "automationCards", "helperRuleCards", "keyCards", "connectCards",
];

/// Fields that name another ticket: kept only when that ticket is in the share.
const TICKET_IDS: [&str; 2] = ["parentId", "partOf"];

/// Never leave the board, wherever they are.
const DROPPED: [&str; 14] = ["sessionId", "session_id", "resumeCommand", "worktree", "workdir", "outputDir", "summaryFile", "transcript", "cwd", "copy", "learnings", "baseSha", "browsers", "secret"];

/// Fields that hold words, where a path is part of what somebody wrote.
const WORDS: [&str; 22] = [
    "text", "body", "title", "summary", "line", "description", "label", "note", "reason", "lastActivity", "runNote", "doing", "question", "answer", "activity", "statusLine", "message", "error", "notice", "content",
    "why", "headline",
];

fn is_path(s: &str) -> bool {
    s.starts_with('/') && !s.starts_with("/api/") && !s.contains('\n') && s[1..].contains('/')
}

/// Takes session ids and paths on this Mac out of a board answer.
pub(super) fn strip(v: &mut Value) {
    match v {
        Value::Object(m) => {
            m.retain(|k, x| !DROPPED.contains(&k.as_str()) && !(x.as_str().is_some_and(is_path) && !WORDS.contains(&k.as_str())));
            m.values_mut().for_each(strip);
        }
        Value::Array(a) => {
            a.retain(|x| !x.as_str().is_some_and(is_path));
            a.iter_mut().for_each(strip);
        }
        _ => {}
    }
}

fn is_ticket(s: &str) -> bool {
    s.strip_prefix("t_").is_some_and(|r| r.len() > 8 && r.as_bytes()[..8].iter().all(u8::is_ascii_digit))
}

/// Takes the tickets that aren't in the share out of a board answer: their rows and ids in lists, and their name and id
/// where something points at one (`{ticketId, title}`, what a follow-up waits for).
pub(super) fn only_inside(v: &mut Value, inside: &dyn Fn(&str) -> bool) {
    let outside = |x: Option<&Value>| x.and_then(Value::as_str).is_some_and(|s| is_ticket(s) && !inside(s));
    match v {
        Value::Object(m) => {
            if outside(m.get("id")) || outside(m.get("ticketId")) {
                for k in ["id", "ticketId", "title"] {
                    m.shift_remove(k);
                }
            }
            m.retain(|k, x| !outside(Some(x)) && !(is_ticket(k) && !inside(k)));
            m.values_mut().for_each(|x| only_inside(x, inside));
        }
        Value::Array(a) => {
            a.retain(|x| !outside(Some(x)) && !outside(x.get("id")));
            a.iter_mut().for_each(|x| only_inside(x, inside));
        }
        _ => {}
    }
}

/// The @name of a teammate's row.
fn handle_of(row: &Map<String, Value>) -> Option<&str> {
    ["handle", "name"].iter().find_map(|k| row.get(*k).and_then(Value::as_str).filter(|v| !v.is_empty()))
}

/// Every teammate id `v` holds as a whole text or a key, with the @name `name` knows for it.
fn names_in(v: &Value, name: &dyn Fn(&str) -> Option<String>, out: &mut Map<String, Value>) {
    let mut add = |s: &str| {
        if personal_id(s) && !out.contains_key(s) && let Some(n) = name(s) {
            out.insert(s.into(), n.into());
        }
    };
    match v {
        Value::String(s) => add(s),
        Value::Object(m) => {
            m.keys().for_each(|k| add(k));
            m.values().for_each(|x| names_in(x, name, out));
        }
        Value::Array(a) => a.iter().for_each(|x| names_in(x, name, out)),
        _ => {}
    }
}

impl Shares {
    /// The @name of who sits at the ticket's desk and gets its messages; None at an empty desk.
    fn sits(&self, slug: &str, id: &str) -> Option<String> {
        let b = self.board()?;
        let t = b.core.tickets.get(slug, id)?;
        let p = ckanban_core::DataDir::new(self.store.root().to_path_buf()).profile(slug)?;
        let who = b.runs.sits_at(slug, &t, &p.record.0);
        let known = b.runs.who(slug).and_then(|w| w.get(&who).and_then(handle_of).map(str::to_string));
        known.or(Some(who)).filter(|n| !n.is_empty() && !personal_id(n))
    }

    /// `T/family-view`: the share's own rows, from the shared ticket down. A sub-feature is one line: its name and column.
    pub(super) fn family_rows(&self, b: &Arc<BoardMode>, s: &Share, rows: Value) -> Value {
        let list = b.core.index.list(&s.profile);
        let Value::Array(rows) = rows else { return json!([]) };
        let inside = |id: &str| family::in_share(&list, &s.ticket_id, id);
        let id_of = |r: &Value| r["id"].as_str().unwrap_or_default().to_string();
        let top = rows.iter().find(|r| id_of(r) == s.ticket_id).and_then(|r| r["depth"].as_u64()).unwrap_or(0);
        let out = rows.into_iter().filter_map(|mut r| {
            let id = id_of(&r);
            let depth = r["depth"].as_u64().unwrap_or(0).saturating_sub(top);
            if inside(&id) {
                r["depth"] = json!(depth);
                if id == s.ticket_id {
                    r["parent"] = Value::Null;
                    r.as_object_mut()?.shift_remove("subFeature");
                }
                return Some(r);
            }
            let below = r["subFeature"] == true && r["parent"].as_str().is_some_and(inside);
            let t = list.idx(&id).filter(|_| below).map(|i| list.at(i))?;
            Some(json!({ "id": id, "depth": depth, "parent": r["parent"], "subFeature": true, "title": t.title, "status": t.status }))
        });
        Value::Array(out.collect())
    }

    /// `only_inside` for one share. Blocking.
    pub(super) fn trim(&self, b: &Arc<BoardMode>, s: &Share, v: &mut Value) {
        let list = b.core.index.list(&s.profile);
        only_inside(v, &|id| family::in_share(&list, &s.ticket_id, id));
        strip(v);
    }

    pub(super) fn board_name(&self, slug: &str) -> String {
        let p = ckanban_core::DataDir::new(self.store.root().to_path_buf()).profile(slug);
        p.and_then(|p| p.record.0.get("name").and_then(Value::as_str).filter(|n| !n.is_empty()).map(str::to_string)).unwrap_or_else(|| slug.to_string())
    }

    /// `ShareView`. Blocking (the ticket, its messages).
    pub(super) fn share_view(&self, s: &Share) -> Value {
        let now = now_ms();
        let here = |p: &Person| self.store.here(&s.id, &p.id, now);
        let people: Vec<Value> = s.people_in().map(|p| json!({ "id": p.id, "name": p.name, "color": p.color, "since": p.since, "here": here(p), "lastAt": p.last_at, "auto": p.auto })).collect();
        let joins: Vec<Value> = s.people.iter().filter(|p| p.state == State::Waiting).map(|p| json!({ "id": p.id, "name": p.name, "at": p.since })).collect();
        let waiting: Vec<Value> = self.log(&s.profile, &s.ticket_id).map(|l| l.lock().pending().iter().filter(|m| m.needs_user()).take(20).map(|m| m.view()).collect()).unwrap_or_default();
        let title = self.ticket(&s.profile, &s.ticket_id).map(|t| t.title.clone()).unwrap_or_default();
        let quiet = s.quiet(now) && !people.iter().any(|p| p["here"] == true);
        json!({
            "id": s.id, "profile": s.profile, "profileName": self.board_name(&s.profile), "ticketId": s.ticket_id, "title": title, "ai": self.sits(&s.profile, &s.ticket_id), "since": s.since,
            "ask": s.ask, "quiet": quiet, "lastVisitAt": s.last_visit_at, "people": people, "joins": joins, "waiting": waiting,
        })
    }

    /// `GET /api/shares` and the `shares.updated` event.
    pub(super) fn all_views(&self) -> Value {
        let shares: Vec<Value> = self.store.open_shares().iter().map(|s| self.share_view(s)).collect();
        json!({ "shares": shares, "address": self.address_view(), "ownerName": self.store.with(|f| f.owner_name.clone()), "unsaved": self.store.unsaved() })
    }

    /// `ShareMe` for whoever holds a pass on this share (None: no pass, or not one of ours).
    pub(super) fn me_view(&self, who: Option<&Visitor>) -> Value {
        let Some(Visitor { share: s, person: p }) = who else { return json!({ "state": "none" }) };
        let ended = |why: Option<&str>| match why {
            Some(w) => json!({ "state": "ended", "why": w }),
            None => json!({ "state": "ended" }),
        };
        if !s.open() {
            // Only somebody who was in learns why.
            return ended(s.why.as_deref().filter(|_| p.state == State::In));
        }
        let owner = || json!({ "name": self.owner_name(), "here": self.owner_here(s, now_ms()) });
        let me = || json!({ "id": p.id, "name": p.name, "color": p.color, "auto": p.auto });
        match p.state {
            State::Waiting => json!({ "state": "waiting", "me": me(), "owner": { "name": self.owner_name() } }),
            State::Declined => json!({ "state": "declined", "me": me(), "owner": { "name": self.owner_name() } }),
            State::In => json!({ "state": "in", "me": me(), "owner": owner(), "ticket": { "profile": s.profile, "id": s.ticket_id } }),
            State::Left => ended(Some("left")),
            State::Removed => ended(Some("removed")),
        }
    }

    /// `share.people`: the owner and who is in.
    pub(super) fn people_view(&self, s: &Share) -> Value {
        let now = now_ms();
        let people: Vec<Value> = s.people_in().map(|p| json!({ "id": p.id, "name": p.name, "color": p.color, "here": self.store.here(&s.id, &p.id, now) })).collect();
        json!({ "type": "share.people", "owner": { "name": self.owner_name(), "here": self.owner_here(s, now) }, "people": people })
    }

    /// `ShareTicket`: the ticket as its colleague sees it, not masked yet. Blocking.
    pub(super) fn share_ticket(&self, b: &Arc<BoardMode>, s: &Share, id: &str) -> Option<Value> {
        let v = b.hooks.views.view_of(&s.profile, id)?;
        self.cut_ticket(b, s, v)
    }

    pub(super) fn cut_ticket(&self, b: &Arc<BoardMode>, s: &Share, v: Value) -> Option<Value> {
        let Value::Object(mut all) = v else { return None };
        let mut out = Map::new();
        for k in TICKET_FIELDS {
            if let Some(x) = all.shift_remove(*k) {
                out.insert((*k).into(), x);
            }
        }
        let list = b.core.index.list(&s.profile);
        let inside = |id: &str| family::in_share(&list, &s.ticket_id, id);
        for k in TICKET_IDS {
            if out.get(k).and_then(Value::as_str).is_some_and(|id| !inside(id)) {
                out.insert(k.into(), Value::Null);
            }
        }
        if out.get("mainTicket").and_then(|m| m.get("id")).and_then(Value::as_str).is_some_and(|id| !inside(id)) {
            out.insert("mainTicket".into(), Value::Null);
        }
        let mut v = Value::Object(out);
        // A field that is only an id of a ticket outside is null, as above; what else names one goes.
        only_inside(&mut v, &inside);
        strip(&mut v);
        // The page can't read the list of teammates, so it gets the names of those this ticket holds.
        let mut names = Map::new();
        if let Some(who) = b.runs.who(&s.profile) {
            names_in(&v, &|id| who.known(id).and_then(handle_of).map(str::to_string), &mut names);
        }
        // A deleted one keeps its plain name, for the "Deleted" mark.
        let gone: Map<String, Value> = b.runs.who(&s.profile).map_or_else(Map::new, |who| {
            names.keys().filter(|id| who.is_deleted(id)).map(|id| (id.clone(), json!(who.known(id).map(label)))).collect()
        });
        v["names"] = Value::Object(names);
        if !gone.is_empty() {
            v["gone"] = Value::Object(gone);
        }
        Some(v)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tickets_outside_are_taken_out() {
        let mut v = json!({
            "id": "t_20261225_aaaa", "dependsOn": ["t_20261225_aaaa", "t_20261225_zzzz"], "followUp": { "note": "n", "wait": { "kind": "ticket", "id": "t_20261225_zzzz", "title": "Secret" } },
            "familyCard": { "finish": [{ "id": "t_20261225_zzzz", "by": 1 }, { "id": "t_20261225_aaaa", "by": 2 }] }, "at": { "t_20261225_zzzz": 1 }, "notes": [{ "ticketId": "t_20261225_zzzz", "title": "Secret", "text": "x" }],
        });
        only_inside(&mut v, &|id| id == "t_20261225_aaaa");
        assert_eq!(v, json!({
            "id": "t_20261225_aaaa", "dependsOn": ["t_20261225_aaaa"], "followUp": { "note": "n", "wait": { "kind": "ticket" } },
            "familyCard": { "finish": [{ "id": "t_20261225_aaaa", "by": 2 }] }, "at": {}, "notes": [{ "text": "x" }],
        }));
    }

    #[test]
    fn a_ticket_brings_the_names_of_its_own_teammates() {
        let (a, b, gone) = ("a".repeat(32), "b".repeat(32), "c".repeat(32));
        let v = json!({ "teammate": a, "guests": { b.clone(): { "key": b } }, "was": [gone], "title": format!("about {a}"), "ai": "claude" });
        let mut out = Map::new();
        names_in(&v, &|id| (id != gone).then(|| format!("n{}", &id[..1])), &mut out);
        assert_eq!(Value::Object(out), json!({ a: "na", b: "nb" }));
    }

    #[test]
    fn paths_and_sessions_are_taken_out_and_words_stay() {
        let mut v = json!({
            "text": "/Users/x/a.txt", "report": "/Users/x/r.md", "sessionId": "s", "url": "/api/attachments/a.png", "n": 1, "command": "/clear",
            "list": [{ "dir": "/tmp/a", "copy": { "dir": "/x/y" }, "path": "src/a.rs" }, "/Users/x/b"],
        });
        strip(&mut v);
        assert_eq!(v, json!({ "text": "/Users/x/a.txt", "url": "/api/attachments/a.png", "n": 1, "command": "/clear", "list": [{ "path": "src/a.rs" }] }));
        for f in ["worktree", "workdir", "sessionId", "resumeCommand", "outputDir", "browsers", "devices", "signInPause", "sendCards", "branchPoint", "source", "earlierSessions", "sameFiles", "folderShare", "shared", "tracking"] {
            assert!(!TICKET_FIELDS.contains(&f), "{f}");
        }
    }
}
