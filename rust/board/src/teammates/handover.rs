//! What a teammate would leave behind: its jobs and desks, each with who can take it, on this board and for one all
//! boards share on every board that has it. `GET teammates/:name/handover` shows it, `delete.rs` asks it again at the
//! moment of deleting.
//!
//! - A job is listed by who does it now, also when that is only so because it is the default.
//! - A desk is listed while work goes on there, rests or waits, and for a ticket not started yet that names it (or its
//!   AI). What only follows the default teammate goes along with the new default, and Done tickets keep the name.

use serde_json::{Map, Value, json};

use super::jobs::{ALERTS_NOTE, ALERTS_TITLE, SMALL_NOTE, SMALL_TITLE, TASKS_NOTE, TASKS_TITLE};
use super::{Refused, Teammates};
use crate::index::desk;
use crate::index::ticket::Tk;
use crate::index::view::attention_of;
use crate::provider::{conversation_provider, known_provider};
use crate::schedules::{cron, runs_on};
use crate::team::ai_rows::runs_on as settle;
use crate::team::jobs::{ALERTS, SMALL, job_off};
use crate::team::layers::Level;
use crate::team::removal::{Holds, Target};

/// A job or desk that needs somebody.
pub struct Item {
    /// "alerts", "small", "small:<board>", "tasks", "tasks:<board>", "schedule:<board>/<id>" or "desk:<board>/<ticket>".
    pub key: String,
    /// The board it is on; None: for all boards.
    pub board: Option<String>,
    /// The schedule's or ticket's id.
    pub id: String,
    pub desk: bool,
    /// It reads text from outside (`provider::outside_refusal`): with nobody who may take it, it goes off instead of holding the
    /// deletion up.
    pub outside: bool,
    pub takers: Vec<String>,
    pub suggested: Option<String>,
    /// What the route shows besides.
    pub view: Map<String, Value>,
}

impl Item {
    pub fn needs_someone(&self) -> bool {
        !(self.outside && self.takers.is_empty())
    }

    fn json(&self, names: &dyn Fn(&str) -> String) -> Value {
        let mut v = self.view.clone();
        v.insert("key".into(), self.key.clone().into());
        v.insert("board".into(), self.board.clone().map(Value::from).unwrap_or(Value::Null));
        v.insert("boardName".into(), self.board.as_deref().map(|b| names(b).into()).unwrap_or(Value::Null));
        v.insert("suggested".into(), self.suggested.clone().map(Value::from).unwrap_or(Value::Null));
        v.insert("takers".into(), json!(self.takers));
        Value::Object(v)
    }
}

/// Everything the deletion of one teammate touches now.
pub struct Leaving {
    pub target: Target,
    pub holds: Holds,
    pub items: Vec<Item>,
    /// Who could be the new default, the suggested one first; empty when it is nobody's default.
    pub defaults: Vec<String>,
    /// Why it can't be deleted at all.
    pub why: Option<String>,
}

impl Leaving {
    pub fn is_default(&self) -> bool {
        self.holds.default_everywhere || !self.holds.default_on.is_empty()
    }
}

/// A ticket not started yet that names its teammate or an AI itself.
fn names_somebody(t: &Tk) -> bool {
    t.s("teammate").is_some_and(|n| !n.trim().is_empty()) || conversation_provider(&t.json).is_some() || t.s("provider").is_some_and(known_provider)
}

fn object(v: Value) -> Map<String, Value> {
    v.as_object().cloned().unwrap_or_default()
}

impl Teammates {
    pub(super) fn board_name(&self, slug: &str) -> String {
        self.runs.profile(slug).and_then(|p| p.get("name").and_then(Value::as_str).filter(|n| !n.is_empty()).map(str::to_string)).unwrap_or_else(|| slug.to_string())
    }

    /// Whether `name` can work now, as board `slug` has it.
    fn can_work(&self, slug: &str, name: &str) -> bool {
        let who = self.team.who(slug);
        who.get(name).is_some_and(|r| self.team.work_of(&settle(r, &self.team.ais())).can)
    }

    /// Whether it may become a default: it can work now, or rests and will.
    fn may_be_default(&self, slug: &str, name: &str) -> bool {
        let who = self.team.who(slug);
        who.get(name).is_some_and(|r| {
            let w = self.team.work_of(&settle(r, &self.team.ais()));
            w.can || w.rests_till.is_some()
        })
    }

    /// The suggested one of `takers`: `first` (the default) when it is among them, else the first who can work now.
    fn suggest(&self, slug: &str, takers: &[String], first: Option<&str>) -> Option<String> {
        let first = first.filter(|f| takers.iter().any(|t| t == f)).map(str::to_string);
        first.or_else(|| takers.iter().find(|t| self.can_work(slug, t)).cloned()).or_else(|| takers.first().cloned())
    }

    /// What `target` holds now and who can take each. Goes over the open tickets of the boards that lose it, in memory.
    pub fn leaving(&self, target: Target) -> Leaving {
        let slug = target.board.clone();
        let holds = self.team.holds(&target);
        let why = if let Some(w) = self.team.waits(&slug) {
            Some(w.to_string())
        } else if holds.last_on.is_empty() {
            None
        } else {
            let on: Vec<String> = holds.last_on.iter().filter(|b| **b != slug).map(|b| self.board_name(b)).collect();
            let place = if holds.last_on.contains(&slug) { "this board".to_string() } else { on.join(", ") };
            let on = if target.by_id { String::new() } else { format!(" on {place}") };
            Some(format!("@{} is the only teammate{on}. Add another one first.", target.handle))
        };
        let mut out = Leaving { holds, items: Vec::new(), defaults: Vec::new(), why, target };
        if out.target.reset {
            return out;
        }
        let t = &out.target;
        if out.is_default() {
            // The new default must be there on every board that needs one.
            let mut can = self.team.takers(t, (!out.holds.default_everywhere).then_some(slug.as_str()), None);
            can.retain(|n| out.holds.default_on.iter().all(|b| self.team.who(b).get(n).is_some()));
            if t.by_id && can.iter().any(|n| self.may_be_default(&slug, n)) {
                can.retain(|n| self.may_be_default(&slug, n));
            }
            if let Some(s) = self.suggest(&slug, &can, None) {
                can.retain(|n| *n != s);
                can.insert(0, s);
            }
            out.defaults = can;
        }
        let next = out.defaults.first().cloned();
        let default_of = |b: &str| if out.holds.default_on.iter().any(|x| x == b) { next.clone() } else {
            let who = self.team.who(b);
            if who.personal { who.starter().map(str::to_string) } else { who.default().and_then(|r| r.get("name")).and_then(Value::as_str).map(str::to_string) }
        };
        let mut items = Vec::new();
        let ais = self.team.ais();
        let mut job = |key: String, board: Option<&str>, kind: &str, title: &str, note: &str| {
            let takers = self.team.takers(t, board, Some(kind));
            // One on Grok can take it, but only when the user picks it (`provider::ONLY_WHEN_PICKED`).
            let at = board.unwrap_or(&slug);
            let who = self.team.who(at);
            let free: Vec<String> = takers.iter().filter(|n| who.get(n).is_some_and(|r| settle(r, &ais)["provider"] != crate::provider::GROK)).cloned().collect();
            let suggested = self.suggest(at, &free, default_of(at).as_deref());
            items.push(Item { key, board: board.map(str::to_string), id: kind.to_string(), desk: false, outside: true, takers, suggested, view: object(json!({ "kind": kind, "title": title, "note": note })) });
        };
        if out.holds.alerts {
            job(ALERTS.into(), None, ALERTS, ALERTS_TITLE, ALERTS_NOTE);
        }
        if out.holds.small {
            job(SMALL.into(), None, SMALL, SMALL_TITLE, SMALL_NOTE);
        }
        for b in &out.holds.small_on {
            job(format!("{SMALL}:{b}"), Some(b), SMALL, SMALL_TITLE, SMALL_NOTE);
        }
        let mut tasks = |key: String, board: Option<&str>, kinds: &[String]| {
            let takers = self.team.takers(t, board, None);
            let at = board.unwrap_or(&slug);
            let suggested = self.suggest(at, &takers, default_of(at).as_deref());
            let view = object(json!({ "kind": "tasks", "title": TASKS_TITLE, "note": TASKS_NOTE, "tasks": kinds }));
            items.push(Item { key, board: board.map(str::to_string), id: "tasks".into(), desk: false, outside: false, takers, suggested, view });
        };
        if !out.holds.tasks.is_empty() {
            tasks("tasks".into(), None, &out.holds.tasks);
        }
        for (b, kinds) in &out.holds.tasks_on {
            tasks(format!("tasks:{b}"), Some(b), kinds);
        }
        for b in &t.boards {
            let who = self.team.who(b);
            let takers = self.team.takers(t, Some(b), None);
            let suggested = self.suggest(b, &takers, default_of(b).as_deref());
            let item = |key: String, id: &str, desk: bool, view: Value| Item { key, board: Some(b.clone()), id: id.into(), desk, outside: false, takers: takers.clone(), suggested: suggested.clone(), view: object(view) };
            for s in self.schedules.files.list_schedules(b) {
                if runs_on::worker(&s, &who).is_some_and(|w| (w.named || t.by_id) && w.name == t.name) {
                    let text = |k: &str| s.get(k).and_then(Value::as_str).unwrap_or("");
                    let view = json!({ "kind": "schedule", "title": text("name"), "note": cron::describe(text("cron")), "scheduleId": text("id"), "enabled": s.get("enabled") == Some(&Value::Bool(true)) });
                    items.push(item(format!("schedule:{b}/{}", text("id")), text("id"), false, view));
                }
            }
            items.extend(self.desks(b, &t.name, t.by_id).into_iter().map(|(id, v)| item(format!("desk:{b}/{id}"), &id, true, v)));
        }
        out.items = items;
        out
    }

    /// The desks on board `slug` where `name` sits: (ticket, what the route shows). `all`: also tickets not started yet that
    /// don't say who does them (older ones, where a permanent ID was the default then: no new default takes them along).
    fn desks(&self, slug: &str, name: &str, all: bool) -> Vec<(String, Value)> {
        let list = self.core.tickets.list(slug);
        let people = self.core.index.people(slug);
        let profile = self.runs.profile(slug).unwrap_or_default();
        let live = &*self.core.reads.live;
        let mut at: Vec<usize> = list.open().to_vec();
        at.extend(self.core.services.runs.running_tickets().iter().filter(|(b, _)| b == slug).filter_map(|(_, id)| list.idx(id)));
        at.sort_unstable();
        at.dedup();
        let mut out = Vec::new();
        for t in at.into_iter().map(|i| list.at(i)) {
            let running = live.running(slug, &t.id);
            if !(all || running || desk::worked(t) || names_somebody(t)) || people.sits(&list, t, &profile) != name {
                continue;
            }
            let session = t.s("sessionId").filter(|s| !s.is_empty()).and_then(|s| live.session(s));
            let (attention, _) = attention_of(&self.core.root, slug, &list, t, live, session.as_ref());
            let b = desk::block(&list, t, &profile, &people, running, live.host(slug, &t.id).as_ref(), &attention);
            let of = |k: &str| b.get(k).cloned().unwrap_or(Value::Null);
            let mut item = json!({
                "kind": if t.tool { "task" } else { "desk" }, "ticketId": t.id, "title": t.title, "status": t.status, "outcome": t.get("outcome"), "state": of("state"), "restsTill": of("restsTill"),
                "attention": attention, "step": of("step"), "steps": of("steps"), "running": running,
            });
            if super::now::plan_ready(t, session.as_ref(), &attention) {
                item["planReady"] = true.into();
            }
            out.push((t.id.clone(), item));
        }
        out
    }

    /// `GET teammates/:name/handover`.
    pub fn handover(&self, slug: &str, name: &str, scope: Option<&str>) -> Result<Value, Refused> {
        let target = self.team.delete_target(slug, name, scope, false)?;
        Ok(self.handover_view(&self.leaving(target)))
    }

    pub(super) fn default_view(&self, l: &Leaving) -> Value {
        if !l.is_default() {
            return Value::Null;
        }
        // Only the candidates shown, on boards whose default will change. Shared
        // candidates need one timestamp plus any local exceptions, not a copy per board.
        let candidates = |b: &str, local_only: bool| {
            let who = self.team.who(b);
            l.defaults.iter().filter_map(|name| {
                let r = who.get(name)?;
                let global = r.get("source").and_then(Value::as_str) == Some("global");
                if global && local_only {
                    return None;
                }
                let shared = global || r.get("base").and_then(Value::as_str) == Some("global");
                Some((name.clone(), json!([r.get("source"), shared, r.get("updatedAt")])))
            }).collect::<Map<String, Value>>()
        };
        let versions = candidates(&l.target.board, false);
        let shared: Map<String, Value> = self.team.level_presets(None).iter().filter_map(|r| {
            let name = r.get("name")?.as_str()?;
            versions.contains_key(name).then(|| (name.to_string(), json!(r.get("updatedAt"))))
        }).collect();
        let effective: Map<String, Value> = l.holds.default_on.iter().filter_map(|b| {
            let local = candidates(b, true);
            (!local.is_empty()).then(|| (b.clone(), Value::Object(local)))
        }).collect();
        let names = |b: &str| self.board_name(b);
        json!({
            "everywhere": l.holds.default_everywhere, "boards": l.holds.default_on.iter().map(|b| json!({ "board": b, "boardName": names(b) })).collect::<Vec<_>>(),
            "versions": versions, "effective": effective, "shared": shared, "suggested": l.defaults.first(), "takers": l.defaults,
        })
    }

    pub(super) fn shared_version(&self, l: &Leaving) -> Option<Value> {
        if !l.target.with_own {
            return None;
        }
        self.team.level_presets(None).iter().find(|r| r["name"] == l.target.name).map(|r| json!(r.get("updatedAt")))
    }

    pub fn handover_view(&self, l: &Leaving) -> Value {
        let t = &l.target;
        let names = |b: &str| self.board_name(b);
        let (mut meetings, mut visits) = (Vec::new(), Vec::new());
        for b in t.boards.iter().filter(|_| !t.reset) {
            for (_, p) in self.places(b).into_iter().filter(|(w, _)| *w == t.name) {
                let mut v = json!({ "board": b, "boardName": names(b), "ticketId": p["ticketId"], "huddleId": p["huddleId"], "title": p["title"] });
                match p["kind"].as_str() {
                    Some("meeting") => meetings.push(v),
                    Some("visit") => {
                        let (answers, unanswered) = self.visit(b, p["ticketId"].as_str().unwrap_or(""), &t.name);
                        v["answers"] = answers.into();
                        v["unanswered"] = unanswered.into();
                        visits.push(v);
                    }
                    _ => {}
                }
            }
        }
        let of = |desk: bool| l.items.iter().filter(|i| i.desk == desk).map(|i| i.json(&names)).collect::<Vec<_>>();
        let default = self.default_view(l);
        let mut view = json!({
            "name": t.name, "handle": t.handle, "version": t.version, "label": crate::team::people::label(&t.row), "scope": if t.level == Level::Global { "global" } else { "board" }, "reset": t.reset,
            "canDelete": l.why.is_none(), "why": l.why, "default": default, "jobs": of(false), "desks": of(true),
            "leaves": { "meetings": meetings, "visits": visits }, "squads": self.team.squads_of(t), "people": self.takers_view(l),
        });
        if let Some(version) = self.shared_version(l) {
            view["sharedVersion"] = version;
        }
        view
    }

    /// What becomes of `name`'s visit to ticket `id` once it is deleted: whether an answer still comes, and how many
    /// messages get none (those not started, kept for it; an AI's own teammate leaves them to its AI, and one of the gallery's can still be
    /// asked by name).
    fn visit(&self, slug: &str, id: &str, name: &str) -> (bool, usize) {
        let Some(t) = self.core.tickets.get(slug, id) else { return (false, 0) };
        let gallery = crate::team::presets::is_builtin(name);
        let turns: Vec<bool> = desk::visits(&t, &self.core.index.people(slug))
            .into_iter()
            .filter(|(who, _)| who == name)
            .map(|(_, x)| x["status"] != "working" && x["kind"] == "teammate" && !gallery)
            .collect();
        (turns.contains(&false), turns.iter().filter(|left| **left).count())
    }

    /// Everybody named as a taker, once: whether they can work now and why they can't do a job that reads outside text.
    fn takers_view(&self, l: &Leaving) -> Vec<Value> {
        let ais = self.team.ais();
        let faces = crate::team::people::faces(&self.core.root);
        let mut out: Vec<Value> = Vec::new();
        for b in std::iter::once(&l.target.board).chain(l.target.boards.iter().filter(|b| **b != l.target.board)) {
            for r in self.team.who(b).rows.iter().filter(|r| r.get("name").and_then(Value::as_str) != Some(l.target.name.as_str())) {
                let name = r.get("name").cloned().unwrap_or(Value::Null);
                if out.iter().any(|p| p["name"] == name) {
                    continue;
                }
                let r = settle(r, &ais);
                let w = self.team.work_of(&r);
                let mut v = crate::team::people::card(&r, &faces);
                v["handle"] = json!(crate::team::jobs::handle_of(&r));
                v["ai"] = r.get("provider").cloned().unwrap_or(Value::Null);
                v["canWork"] = json!(w.can);
                v["restsTill"] = json!(w.rests_till);
                v["why"] = json!(w.why);
                v["outsideJobs"] = json!(job_off(SMALL, r.get("provider").and_then(Value::as_str).unwrap_or("")));
                out.push(v);
            }
        }
        out
    }
}
