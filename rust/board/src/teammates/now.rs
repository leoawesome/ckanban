//! Right now: where each teammate of one board works, visits, sits in a meeting or waits, and their counts.
//!
//! Nothing here walks the board's tickets or opens a chat or log: the desks come from the ticket index's list of taken
//! ones (`BoardList::seated`), Planning candidates and live runs, the meetings from the open ones in memory, the floating chats from the
//! work going on (`activity`).

use serde_json::{Map, Value, json};

use super::Teammates;
use crate::activity::{self, Kind};
use crate::index::desk;
use crate::index::ticket::Tk;
use crate::index::view::attention_of;

/// A state where the user has to do something.
const NEEDS_YOU: [&str; 3] = ["need", "pick", "back"];
/// The order places are listed in: what goes on first, then what waits.
const ORDER: [&str; 7] = ["working", "need", "pick", "back", "rest", "idle", "done"];

/// One place a teammate is at: whose it is, and the place as the route gives it.
pub type Place = (String, Value);

fn place(kind: &str, state: &str, title: &str) -> Map<String, Value> {
    let v = json!({
        "kind": kind, "ticketId": null, "huddleId": null, "chatId": null, "title": title, "state": state, "note": null,
        "step": null, "steps": null, "restsTill": null, "since": null,
    });
    v.as_object().cloned().unwrap_or_default()
}

// Keep in sync with planReady in board/needMe.ts. A previous or undone plan is an ordinary reply.
pub(super) fn plan_ready(t: &Tk, session: Option<&Value>, attention: &Value) -> bool {
    let card = t.get("cardWrite");
    attention["kind"] == "reply"
        && ckanban_core::jsnum::truthy(card.and_then(|c| c.get("before")))
        && card.and_then(|c| c.get("uuid")).and_then(Value::as_str).is_some_and(|id| {
            !id.is_empty() && session.and_then(|s| s.get("pendingProposalId")).and_then(Value::as_str) == Some(id)
        })
}

impl Teammates {
    /// Everybody's places on board `slug`.
    pub fn places(&self, slug: &str) -> Vec<Place> {
        let list = self.core.tickets.list(slug);
        let people = self.core.index.people(slug);
        let profile = self.runs.profile(slug).unwrap_or_default();
        let live = &*self.core.reads.live;
        let mut at: Vec<usize> = list.seated().to_vec();
        at.extend_from_slice(list.planning_desks());
        // A reply in Planning, or on a Done card: somebody works there too.
        at.extend(self.core.services.runs.running_tickets().iter().filter(|(b, _)| b == slug).filter_map(|(_, id)| list.idx(id)));
        at.sort_unstable();
        at.dedup();
        let mut out: Vec<Place> = Vec::new();
        for t in at.into_iter().map(|i| list.at(i)) {
            let running = live.running(slug, &t.id);
            let session = t.s("sessionId").filter(|s| !s.is_empty()).and_then(|s| live.session(s));
            let (attention, _) = attention_of(&self.core.root, slug, &list, t, live, session.as_ref());
            if running || desk::worked(t) || (!t.tool && t.status == "planning" && !attention.is_null()) {
                let b = desk::block(&list, t, &profile, &people, running, live.host(slug, &t.id).as_ref(), &attention);
                if let Some(who) = b.get("who").and_then(Value::as_str) {
                    let mut p = place(if t.tool { "task" } else { "desk" }, b.get("state").and_then(Value::as_str).unwrap_or("idle"), &t.title);
                    p.insert("ticketId".into(), t.id.clone().into());
                    for k in ["step", "steps", "restsTill", "since"] {
                        p.insert(k.into(), b.get(k).cloned().unwrap_or(Value::Null));
                    }
                    // What it does, or what it waits for.
                    p.insert("note".into(), b.get("doing").or_else(|| attention.get("label")).cloned().unwrap_or(Value::Null));
                    if plan_ready(t, session.as_ref(), &attention) {
                        p.insert("planReady".into(), true.into());
                    }
                    if !attention.is_null() {
                        p.insert("attention".into(), attention);
                    }
                    if let Some(outcome) = t.s("outcome") {
                        p.insert("outcome".into(), outcome.into());
                    }
                    out.push((who.to_string(), Value::Object(p)));
                }
            }
            let mut seen: Vec<String> = Vec::new();
            for (who, x) in desk::visits(t, &people) {
                if seen.contains(&who) {
                    continue;
                }
                let rests = x.get("status").and_then(Value::as_str) == Some(desk::HELD);
                let mut p = place("visit", if rests { "rest" } else { "working" }, &t.title);
                p.insert("ticketId".into(), t.id.clone().into());
                p.insert("restsTill".into(), x.get("restsTill").filter(|_| rests).cloned().unwrap_or(Value::Null));
                p.insert("since".into(), x.get("at").cloned().unwrap_or(Value::Null));
                seen.push(who.clone());
                out.push((who, Value::Object(p)));
            }
        }
        for s in self.core.services.huddles.seats(slug) {
            let text = |k: &str| s.get(k).and_then(Value::as_str).unwrap_or("");
            let title = list.get(text("ticketId")).map(|t| t.title.clone()).unwrap_or_default();
            let mut p = place("meeting", text("state"), &title);
            for (k, from) in [("ticketId", "ticketId"), ("huddleId", "huddleId"), ("note", "note"), ("restsTill", "restsTill"), ("step", "done"), ("steps", "total")] {
                p.insert(k.into(), s.get(from).cloned().unwrap_or(Value::Null));
            }
            out.push((people.called(text("who"), false, ""), Value::Object(p)));
        }
        for w in activity::now().into_iter().filter(|w| w.kind == Kind::Floating && w.slug == slug) {
            let Some(who) = w.who.as_deref() else { continue };
            let mut p = place("chat", "working", w.label.as_deref().filter(|l| !l.is_empty()).unwrap_or("New chat"));
            p.insert("chatId".into(), w.place.clone().map(Value::from).unwrap_or(Value::Null));
            p.insert("since".into(), ckanban_core::time::iso(w.started_ms as f64).into());
            out.push((people.called(who, false, ""), Value::Object(p)));
        }
        out.sort_by_key(|(_, p)| ORDER.iter().position(|s| p["state"] == *s).unwrap_or(ORDER.len()));
        out
    }
}

/// How many of each a teammate has: `{desks, visiting, meetings, tasks, chats, needsYou}`. Tasks and chats are apart from
/// the desks; `needsYou` counts the desks that wait for the user.
pub fn counts(places: &[Place], name: &str) -> Value {
    let mine: Vec<&Value> = places.iter().filter(|(w, _)| w == name).map(|(_, p)| p).collect();
    let n = |k: &str| mine.iter().filter(|p| p["kind"] == k).count();
    let needs = mine.iter().filter(|p| p["kind"] == "desk" && NEEDS_YOU.iter().any(|s| p["state"] == *s)).count();
    json!({ "desks": n("desk"), "visiting": n("visit"), "meetings": n("meeting"), "tasks": n("task"), "chats": n("chat"), "needsYou": needs })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_are_per_teammate_and_kind() {
        let p = |who: &str, kind: &str, state: &str| (who.to_string(), Value::Object(place(kind, state, "x")));
        let all = [p("a", "desk", "working"), p("a", "desk", "pick"), p("a", "task", "need"), p("b", "desk", "back"), p("a", "visit", "rest"), p("a", "meeting", "done"), p("a", "chat", "working")];
        assert_eq!(counts(&all, "a"), json!({ "desks": 2, "visiting": 1, "meetings": 1, "tasks": 1, "chats": 1, "needsYou": 1 }));
        assert_eq!(counts(&all, "c")["desks"], 0);
    }
}
