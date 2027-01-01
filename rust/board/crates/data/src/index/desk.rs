//! The desk: who works at a ticket, in what state, and what waits there. Everything here reads the in-memory ticket
//! and the run states only (no file), so the ticket list can carry a desk for every one of 10,000 tickets.
//!
//! - A teammate rests while the ticket waits for a usage limit (`outcome: "limit"` with `limit`) or, before its first
//!   run, for its own AI (`waitsForAi` in Ready).
//! - A message the user sends to a resting teammate waits in the ticket's `queued` with state "held": it doesn't end
//!   the rest, survives a restart and is read when the teammate is back (`runloop/resting.rs`).

use std::collections::HashMap;
use std::sync::Arc;

use serde_json::{Map, Value, json};

use super::attention::{huddle_ask, huddle_busy};
use super::family::main_of;
use super::store::BoardList;
use super::ticket::Tk;
use crate::team::Team;
use crate::team::who::{Seat, Who};
use ckanban_core::jsnum::truthy;

/// A queued message that waits for a resting teammate.
pub const HELD: &str = "held";
/// What the ticket held before someone else took over (`runloop/desk.rs`), until Undo is no longer offered. Pages get
/// `desk.undo` instead.
pub const UNDO: &str = "deskUndo";
/// After a usage limit resets, the automatic continue waits this much longer (the AI's clock and ours differ).
pub const AFTER_RESET_MS: f64 = 60_000.0;

fn state(m: &Value) -> &str {
    m.get("state").and_then(Value::as_str).unwrap_or("")
}

/// How many messages wait for the resting teammate.
pub fn held(t: &Map<String, Value>) -> usize {
    t.get("queued").and_then(Value::as_array).map_or(0, |q| q.iter().filter(|m| state(m) == HELD).count())
}

/// A queued message the user sent (typed, a form's answer, an outside chat): not another ticket's, a planner's, a
/// huddle's, a follow-up's or an automation's.
pub fn of_user(m: &Map<String, Value>) -> bool {
    !["peer", "fromPlanner", "hostWake", "followUp", "automation"].iter().any(|k| truthy(m.get(*k)))
}

/// The ticket's queue with every message in state `from` set to `to`; None when there is none.
pub fn set_state(t: &Map<String, Value>, from: &str, to: &str) -> Option<Value> {
    set_state_of(t, from, to, |_| true)
}

/// `set_state` for the messages `which` picks.
pub fn set_state_of(t: &Map<String, Value>, from: &str, to: &str, which: impl Fn(&Map<String, Value>) -> bool) -> Option<Value> {
    let q = t.get("queued").and_then(Value::as_array)?;
    let hit = |m: &Value| state(m) == from && m.as_object().is_some_and(&which);
    if !q.iter().any(hit) {
        return None;
    }
    Some(Value::Array(
        q.iter()
            .cloned()
            .map(|mut m| {
                if hit(&m) {
                    m["state"] = to.into();
                }
                m
            })
            .collect(),
    ))
}

/// When the schedule that made the ticket was due (ISO), until the ticket's first start got its copy of the project or
/// somebody took the ticket over: only such a start waits when the online copy can't be reached (`runloop/online_wait.rs`).
pub const SCHEDULE_DUE: &str = "scheduleDue";

/// The ticket waits for the project's online copy before its first run (`waitsForAi` with `online`). Nobody rests then:
/// a message starts it at once.
pub fn waits_for_online(t: &Map<String, Value>) -> bool {
    truthy(t.get("waitsForAi").and_then(|w| w.get("online")))
}

/// What goes from the ticket when somebody takes it over (a message, a stop, a move) or its first start has its copy:
/// from then on it no longer waits or starts by itself. Empty for any other ticket.
pub fn leave_online(t: &Map<String, Value>) -> Map<String, Value> {
    let mut p = Map::new();
    if truthy(t.get(SCHEDULE_DUE)) {
        p.insert(SCHEDULE_DUE.into(), Value::Null);
    }
    if waits_for_online(t) {
        p.insert("waitsForAi".into(), Value::Null);
        p.insert("lastActivity".into(), Value::Null);
    }
    p
}

/// The ticket waits for its AI before its first run (`waitsForAi`, still in Ready).
pub fn waits_to_start(t: &Tk) -> bool {
    waits_to_start_json(&t.json)
}

/// `waits_to_start` for fields about to be written.
pub fn waits_to_start_json(t: &Map<String, Value>) -> bool {
    t.get("status").and_then(Value::as_str) == Some("ready") && t.get("waitsForAi").is_some_and(Value::is_object) && !waits_for_online(t)
}

/// The ticket's work waits for a usage limit.
pub fn waits_for_limit(t: &Tk) -> bool {
    t.status != "done" && t.outcome_is("limit") && t.get("limit").is_some_and(Value::is_object)
}

/// The teammate rests (either way above). When it is back (as the ticket says it) and whether it starts by itself then.
pub fn rest(t: &Tk) -> Option<(Option<&str>, bool)> {
    let at = |k: &str| t.get(k).and_then(|l| l.get("resetAt")).and_then(Value::as_str);
    if waits_to_start(t) {
        return Some((at("waitsForAi"), true));
    }
    waits_for_limit(t).then(|| (at("limit"), truthy(t.get("limit").and_then(|l| l.get("auto")))))
}

/// `rest` at a usage limit only: a ticket can also wait for an AI that isn't signed in or installed, which no time ends.
fn rest_at_limit(t: &Tk) -> Option<(Option<&str>, bool)> {
    rest(t).filter(|_| !waits_to_start(t) || t.get("waitsForAi").and_then(|w| w.get("limit")) != Some(&Value::Bool(false)))
}

/// The usage limit a ticket stands at, for its row: `{until, auto}` (`until` null: not known), or null. `auto`: it goes on by
/// itself and needs nobody; else `attention` is about that limit. A main ticket also rests with its tasks: the first one back
/// says when. Null while it or one of its tasks works, and while its plan is paused (only the user resumes that).
pub fn rests_json(list: &BoardList, t: &Tk, attention: &Value, running: &dyn Fn(&str) -> bool) -> Value {
    let auto = match attention.get("kind").and_then(Value::as_str) {
        None => true,
        Some("limit") => false,
        Some(_) => return Value::Null,
    };
    let tasks = || list.direct_tasks(&t.id).filter(|_| t.main);
    if t.status == "done" || (auto && (t.plan_state() == Some("paused") || running(&t.id) || tasks().any(|k| running(&k.id)))) {
        return Value::Null;
    }
    let at = |t: &Tk| rest_at_limit(t).filter(|r| r.1 == auto).map(|r| r.0.map(str::to_string));
    // Its own first; ISO times sort as text, one without a time comes last.
    let own = at(t).or_else(|| tasks().filter_map(|k| at(k)).min_by_key(|u| (u.is_none(), u.clone())));
    own.map_or(Value::Null, |until| json!({ "until": until, "auto": auto }))
}

/// When the ticket's limit wait is over (ms): its reset and a minute, or exactly the time the user picked ("start again
/// at 16:00"). None: not known.
pub fn due_at(t: &Tk) -> Option<f64> {
    let l = t.get("limit")?;
    let at = ckanban_core::time::parse_date(l.get("resetAt")?.as_str()?)?;
    Some(if truthy(l.get("userSet")) { at } else { at + AFTER_RESET_MS })
}

/// `limit` once a message waits: it starts by itself at the reset even when the automatic continue was off or used up
/// for the day (the user asked for something). Remembers what it was, for a message taken back (`unhold_limit`).
pub fn hold_limit(limit: &Map<String, Value>) -> Option<Value> {
    if truthy(limit.get("auto")) {
        return None;
    }
    let mut l = limit.clone();
    l.insert("auto".into(), Value::Bool(true));
    let was = if truthy(l.shift_remove("capped").as_ref()) { "capped" } else { "off" };
    l.insert("autoFor".into(), json!({ "message": true, "was": was }));
    Some(Value::Object(l))
}

/// `limit` after the last waiting message was taken back.
pub fn unhold_limit(limit: &Map<String, Value>) -> Option<Value> {
    let was = limit.get("autoFor")?.get("was").and_then(Value::as_str).unwrap_or("off").to_string();
    let mut l = limit.clone();
    l.shift_remove("autoFor");
    l.insert("auto".into(), Value::Bool(false));
    if was == "capped" {
        l.insert("capped".into(), Value::Bool(true));
    }
    Some(Value::Object(l))
}

// ---- who sits there ----

/// The AI ticket `t` is on or picked: its conversation's, its own `provider`, its kind's "Who does tasks" row, else its main
/// ticket's. An AI the user removed counts only for a conversation that is on it. None when it only follows the board, whose default teammate then sits at its desk.
pub fn picked<'a>(list: &'a BoardList, t: &'a Tk, profile: Option<&'a Map<String, Value>>) -> Option<&'a str> {
    use crate::provider::{conversation_provider, in_use, known_provider};
    if let Some(p) = conversation_provider(&t.json).or_else(|| t.s("provider").filter(|p| known_provider(p) && !in_use::removed(p))) {
        return Some(p);
    }
    let row = if t.tool { crate::tickets::norm::kind_provider(t.s("kind"), profile.and_then(|p| p.get("taskModels"))) } else { None };
    // A main ticket's own AI never comes from a main ticket above it.
    row.or_else(|| main_of(list, t).map(|i| list.at(i)).filter(|m| m.id != t.id).and_then(|m| picked(list, m, profile)))
}

/// Which AI works ticket `t` (a provider id), from the board's list in memory: the one it is on or picked, else the
/// board's. The same order as `Tickets::provider_of`.
pub fn ai_of<'a>(list: &'a BoardList, t: &'a Tk, profile: &'a Map<String, Value>) -> &'a str {
    crate::provider::resolve_provider(None, None, picked(list, t, Some(profile)), profile.get("provider").and_then(Value::as_str))
}

/// A board's teammates as a list of desks needs them, taken once for the whole list (`Index::people`).
#[derive(Default)]
pub struct People {
    /// None: the board has no teammates yet, every desk goes by its AI's id.
    pub who: Option<Arc<Who>>,
    team: Option<Arc<Team>>,
    /// The AI of an older teammate saved without one, by name: asked once, not once per ticket.
    unset: parking_lot::Mutex<HashMap<String, Option<&'static str>>>,
}

/// What a ticket runs on, beside what its teammate runs on (None: nobody sits there).
pub struct TicketRun {
    pub ai: String,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub mate: Option<(&'static str, Option<String>)>,
}

/// A permanent teammate ID pins the owner. Its saved provider is a snapshot.
/// Legacy tickets without an ID still use their original assignment rules.
pub fn personal_agent<'a>(t: &Tk, who: &'a Who) -> Option<&'a Map<String, Value>> {
    let id = t.s("teammate").filter(|id| crate::team::memory::personal_id(id))?;
    who.get(id).filter(|r| who.personal && r.contains_key("botId"))
}

/// Linked Claude chats have a session before their first board run and
/// therefore may lack both the started flag and conversationProvider.
pub fn existing_agent(t: &Tk) -> Option<&str> {
    crate::provider::conversation_provider(&t.json).or_else(|| {
        (t.s("teammate").is_some_and(crate::team::memory::personal_id)
            && t.is("workdir") && t.is("sessionId") && !t.is("freshSession"))
            .then_some(crate::provider::CLAUDE)
    })
}

/// Project the same settings in the drawer and the first conversation write.
/// Never carry a model name across products. Keep compatible effort overrides.
/// A ticket nobody started that names an AI the user removed, and no teammate, gets the default teammate with its AI.
pub fn agent_change(t: &Tk, who: &Who) -> Option<Map<String, Value>> {
    let adrift = names_removed(t) && who.personal;
    let row = if adrift { who.choice(who.starter()?)? } else { personal_agent(t, who)? };
    let ai = row.get("provider")?.as_str()?;
    if t.s("provider") == Some(ai) || existing_agent(t).is_some() {
        return None;
    }
    let effort = t.s("effort").filter(|e| crate::tickets::norm::valid_effort_for(ai, e));
    let mut patch = Map::new();
    patch.insert("provider".into(), ai.into());
    for key in ["model", "effort"] {
        let val = if key == "effort" { effort.map(Value::from) } else { None };
        patch.insert(key.into(), val.or_else(|| row.get(key).cloned()).unwrap_or(Value::Null));
    }
    patch.insert("ultracode".into(), Value::Null);
    if adrift {
        patch.insert("teammate".into(), row.get("name").cloned().unwrap_or(Value::Null));
    }
    Some(patch)
}

/// Not started, for no teammate, and the AI it names was removed.
pub fn names_removed(t: &Tk) -> bool {
    !t.s("teammate").is_some_and(|n| !n.trim().is_empty()) && existing_agent(t).is_none() && t.s("provider").is_some_and(crate::provider::in_use::removed)
}

impl People {
    pub fn of(team: Option<Arc<Team>>, slug: &str) -> People {
        let who = team.as_ref().map(|t| t.who(slug)).filter(|w| w.personal || !w.rows.is_empty());
        People { who, team, ..Default::default() }
    }

    fn ai_for(&self, row: &Map<String, Value>) -> Option<&'static str> {
        let text = |k: &str| row.get(k).and_then(Value::as_str);
        if let Some(ai) = text("provider").and_then(crate::provider::choice::ai_id) {
            return Some(ai);
        }
        let team = self.team.as_ref()?;
        *self.unset.lock().entry(text("name").unwrap_or("").to_string()).or_insert_with(|| team.ai_for(row))
    }

    /// The handle of who sits at `t`'s desk (`at_desk`), on a board without teammates the AI's id.
    pub fn sits(&self, list: &BoardList, t: &Tk, profile: &Map<String, Value>) -> String {
        let seat = self.who.as_deref().and_then(|w| at_desk(list, t, Some(profile), w, &|r| self.ai_for(r))).map(|s| s.name);
        if self.who.as_ref().is_some_and(|w| w.personal) {
            return seat.unwrap_or_default();
        }
        seat.or_else(|| t.s("teammate").filter(|n| !n.is_empty()).map(str::to_string)).unwrap_or_else(|| ai_of(list, t, profile).to_string())
    }

    /// The handle of who `sits` gives, also of a hidden or deleted teammate.
    pub fn handle_of(&self, who: &str) -> Option<&str> {
        self.who.as_ref()?.known(who).map(crate::team::jobs::handle_of)
    }

    /// The plain name of who `sits` gives, also of a hidden or deleted teammate; an AI's name when no teammate has that id.
    pub fn label_of(&self, who: &str) -> Option<String> {
        let row = self.who.as_ref().and_then(|w| w.known(who)).map(crate::team::people::label);
        row.or_else(|| crate::provider::choice::ai_id(who).map(|ai| crate::provider::provider_name(ai).to_string()))
    }

    /// What ticket `t` runs on when that isn't its teammate's AI and model. A ticket's own model is its `model`; a
    /// permanent teammate leaves a copy of its own there (`Seat::fields`), so the copy alone is nothing to tell. From memory.
    pub fn runs_apart(&self, list: &BoardList, t: &Tk, profile: &Map<String, Value>) -> Option<TicketRun> {
        let who = self.who.as_deref();
        // Not started yet, and its teammate moved to another AI: it goes along.
        if who.is_some_and(|w| agent_change(t, w).is_some()) {
            return None;
        }
        let text = |v: Option<&str>| v.filter(|s| !s.is_empty()).map(str::to_string);
        let mate = who.and_then(|w| at_desk(list, t, Some(profile), w, &|r| self.ai_for(r))).and_then(|s| s.row).and_then(|r| Some((self.ai_for(r)?, text(r.get("model").and_then(Value::as_str)))));
        let (ai, model) = (ai_of(list, t, profile).to_string(), text(t.s("model")));
        let same = match &mate {
            Some((theirs, m)) => *theirs == ai && (model.is_none() || *m == model),
            None => model.is_none(),
        };
        (!same).then(|| TicketRun { ai, model, effort: text(t.s("effort")), mate })
    }

    /// The handle now of who was called `name` at `at` (an ISO time): a teammate renamed since has its new one, and an
    /// AI's id (`ai`) means that AI's own teammate.
    pub fn called(&self, name: &str, ai: bool, at: &str) -> String {
        let Some(w) = &self.who else { return name.to_string() };
        if ai {
            return w.name_of_ai(name);
        }
        let mut t = Map::new();
        t.insert("teammate".into(), name.into());
        t.insert("teammateAt".into(), at.into());
        w.at_desk(&t, None).map(|s| s.name).unwrap_or_else(|| name.to_string())
    }

    /// The visitor of a guest turn or a guest entry, by its handle now (`key`: an AI's id or the teammate's name then).
    fn visitor(&self, key: &str, x: &Value, at: &str) -> String {
        self.called(key, x.get("kind").and_then(Value::as_str) != Some("teammate"), at)
    }
}

/// Who sits at ticket `t`'s desk: its own `teammate`, else the teammate of the AI it is on or picked, else (a
/// subticket) its main ticket's teammate, else the board's default. None: the board has no teammates yet. From memory;
/// `who` is taken once for a whole list (`Index::who`).
pub fn at_desk<'w>(list: &BoardList, t: &Tk, profile: Option<&Map<String, Value>>, who: &'w Who, ai_for: &dyn Fn(&Map<String, Value>) -> Option<&'static str>) -> Option<Seat<'w>> {
    let own = |t: &Tk| t.s("teammate").is_some_and(|n| !n.trim().is_empty());
    let on = picked(list, t, profile);
    if !own(t)
        && !t.tool
        && let Some(m) = main_of(list, t).map(|i| list.at(i)).filter(|m| m.id != t.id && own(m))
        && let Some(seat) = who.at_desk(&m.json, None)
        // Only while it runs on the AI this ticket gets.
        && seat.row.is_some_and(|r| on.is_none_or(|p| ai_for(r) == Some(p)))
    {
        return Some(seat);
    }
    // Not started, and the AI it names was removed: it goes to the default teammate like any new ticket.
    if who.personal && on.is_none() && names_removed(t) {
        let row = who.choice(who.starter()?)?;
        return Some(Seat { name: who.starter()?.to_string(), row: Some(row) });
    }
    who.at_desk(&t.json, on)
}

/// (the step it is at, how many steps, that step's words) from the plan its run wrote (`set_plan`). The step is the one
/// it does now, else the first still to do; every step done: the last.
pub fn steps(t: &Tk) -> Option<(usize, usize, &str)> {
    let items = t.get("runPlan")?.get("items")?.as_array()?;
    let of = |i: &'_ &Value| i.get("state").and_then(Value::as_str) != Some("dropped");
    let live: Vec<&Value> = items.iter().filter(of).collect();
    let at = |s: &str| live.iter().position(|i| i.get("state").and_then(Value::as_str) == Some(s));
    let n = live.len();
    if n == 0 {
        return None;
    }
    let i = at("doing").or_else(|| at("todo")).unwrap_or(n - 1);
    Some((i + 1, n, live[i].get("text").and_then(Value::as_str).unwrap_or("")))
}

fn steps_done(t: &Tk) -> bool {
    !t.get("runPlan").and_then(|p| p.get("items")).and_then(Value::as_array).is_some_and(|a| a.iter().any(|i| matches!(i.get("state").and_then(Value::as_str), Some("doing" | "todo"))))
}

/// The guest turns not over yet, each with its visitor's handle now: at work, waiting for its own earlier one, or kept
/// for a visitor at its limit (`HELD`).
pub fn visits<'a>(t: &'a Tk, people: &People) -> Vec<(String, &'a Value)> {
    let on = |x: &&Value| matches!(x.get("status").and_then(Value::as_str), Some("working" | "queued" | HELD));
    let turns = t.get("guestTurns").and_then(Value::as_array).into_iter().flatten().filter(on);
    turns.filter_map(|x| Some((people.visitor(x.get("key")?.as_str()?, x, x.get("at").and_then(Value::as_str).unwrap_or("")), x))).collect()
}

/// The visitors answering now (a chat guest's turn at work or waiting for its own earlier one), each once.
pub fn visiting(t: &Tk, people: &People) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for (who, x) in visits(t, people) {
        if x.get("status").and_then(Value::as_str) != Some(HELD) && !out.contains(&who) {
            out.push(who);
        }
    }
    out
}

/// Somebody works at this desk: its work goes on, rests or waits for the user.
pub fn worked(t: &Tk) -> bool {
    matches!(t.status.as_str(), "in_progress" | "review") || rest(t).is_some()
}

/// `worked`, or a visitor is there (also one that rests).
pub fn taken(t: &Tk) -> bool {
    let guest = |x: &Value| matches!(x.get("status").and_then(Value::as_str), Some("working" | "queued" | HELD));
    worked(t) || t.get("guestTurns").and_then(Value::as_array).is_some_and(|a| a.iter().any(guest))
}

/// A ticket's `desk` block. `running`: its run is live; `host`: its open meeting (`host_states`); `attention`: what it
/// needs from the user, as the card shows it (null: nothing, or put off).
///
/// `who` and `state` are always there; the rest only when there is something to say, so a Done ticket costs the list a
/// few bytes.
pub fn block(list: &BoardList, t: &Tk, profile: &Map<String, Value>, people: &People, running: bool, host: Option<&Value>, attention: &Value) -> Map<String, Value> {
    let mut m = Map::new();
    let mut put = |k: &str, v: Value| {
        if !v.is_null() {
            m.insert(k.into(), v);
        }
    };
    let sits = people.sits(list, t, profile);
    let text = |v: Option<&Value>| v.and_then(Value::as_str).filter(|s| !s.is_empty()).map(Value::from).unwrap_or(Value::Null);
    let at = |k: &str, f: &str| text(t.get(k).and_then(|x| x.get(f)));
    let visits = visiting(t, people);
    if t.status == "done" && !running {
        if !sits.is_empty() { put("who", sits.into()); }
        put("state", "done".into());
        if !visits.is_empty() {
            put("visiting", json!(visits));
        }
        return m;
    }
    let rest = rest(t);
    let asks = attention.get("kind").and_then(Value::as_str);
    let nobody = sits.is_empty() || waits_to_start(t) && truthy(t.get("waitsForAi").and_then(|w| w.get("nobody")));
    let state = if running {
        "working"
    } else if nobody {
        "empty"
    } else if huddle_busy(host) && huddle_ask(host).is_none() {
        "meeting"
    } else if asks == Some("huddle") {
        "back"
    } else if rest.is_some_and(|(_, by_itself)| !by_itself) {
        "pick"
    } else if rest.is_some() {
        "rest"
    } else if asks == Some("review") || (t.status == "review" && t.outcome_is("done") && asks.is_none()) {
        "done"
    } else if asks.is_some() || (t.tool && ["needs_input", "failed", "blocked"].iter().any(|o| t.outcome_is(o))) {
        // A task asks its main ticket, not the user: it has no `attention` of its own.
        "need"
    } else {
        "idle"
    };
    put("who", if nobody { Value::Null } else { sits.as_str().into() });
    if nobody && !sits.is_empty() {
        // The seat's name once someone can sit there.
        put("for", sits.into());
    }
    put("state", state.into());
    if let Some((till, by_itself)) = rest.filter(|_| !running && !nobody) {
        put("restsTill", till.map(Value::from).unwrap_or(Value::Null));
        put("byItself", by_itself.into());
    }
    // A chat reply after the work is done isn't "step 7 of 7".
    let plan = steps(t).filter(|_| !running || !steps_done(t) || t.get("runPlan").and_then(|p| p.get("runStartedAt")) == t.get("runStartedAt"));
    if let Some((step, steps, _)) = plan {
        put("step", step.into());
        put("steps", steps.into());
    }
    if running {
        put("doing", plan.map(|p| p.2).filter(|s| !s.is_empty()).map(Value::from).unwrap_or_else(|| text(t.get("lastActivity"))));
    }
    put("since", match state {
        "working" => text(t.get("runStartedAt")),
        "empty" => at("waitsForAi", "since"),
        "rest" | "pick" if t.outcome_is("limit") => at("limit", "at"),
        "rest" => at("waitsForAi", "since"),
        "meeting" => text(host.and_then(|h| h.get("startedAt"))),
        "back" | "need" | "done" => text(attention.get("since")),
        _ => Value::Null,
    });
    if !visits.is_empty() {
        put("visiting", json!(visits));
    }
    if let Some(h) = host
        && h.get("id").is_some()
    {
        put("meeting", json!({ "id": h.get("id"), "done": h.get("done").cloned().unwrap_or(json!(0)), "total": h.get("helpers").cloned().unwrap_or(json!(0)) }));
    }
    if held(&t.json) > 0 {
        put("held", held(&t.json).into());
    }
    // Messages kept for a visitor at its limit (runloop `guest_held`).
    let guests = t.get("guestTurns").and_then(Value::as_array).map_or(0, |a| a.iter().filter(|x| x.get("status").and_then(Value::as_str) == Some(HELD)).count());
    if guests > 0 {
        put("heldForVisitors", guests.into());
    }
    let gone = |u: &Map<String, Value>| people.who.as_deref().is_some_and(|w| undo_gone(u, w));
    if let Some(u) = t.get(UNDO).and_then(Value::as_object).filter(|u| !gone(u)) {
        let at = u.get("at").and_then(Value::as_str).unwrap_or("");
        let name = u.get("who").and_then(Value::as_str).unwrap_or("");
        put("undo", json!({ "who": people.called(name, false, at), "at": at }));
    }
    m
}

/// The one an Undo at the desk (`deskUndo`) would put back was deleted since: there is nobody to undo to.
pub fn undo_gone(undo: &Map<String, Value>, who: &Who) -> bool {
    undo.get("before").and_then(Value::as_object).filter(|b| b.get("teammate").and_then(Value::as_str).is_some_and(|n| !n.trim().is_empty())).is_some_and(|b| who.at_desk(b, None).is_none_or(|s| s.row.is_none()))
}

// ---- who was here ----

/// Who worked at this desk and who visited, oldest first: `{who, kind: "desk"|"visit", from, to, restsTill?}` (`to`
/// null: still here). Desk stays come from the hand-offs kept with the earlier conversations, visits from the guests'
/// own entries (`guests`). Only for the one ticket somebody opened.
pub fn been(t: &Tk, sits: &str, people: &People, running: bool) -> Vec<Value> {
    let s = |v: Option<&Value>| v.and_then(Value::as_str).filter(|x| !x.is_empty()).map(str::to_string);
    let mut out: Vec<(String, Value)> = Vec::new();
    let mut from = s(t.get("firstRunAt")).or_else(|| s(t.get("createdAt"))).unwrap_or_default();
    for h in t.get("earlierSessions").and_then(Value::as_array).into_iter().flatten().filter_map(|e| e.get("handoff")) {
        let mate = s(h.get("fromTeammate"));
        let ai = mate.is_none();
        let Some(who) = mate.or_else(|| s(h.get("from"))) else { continue };
        let to = s(h.get("at")).unwrap_or_default();
        let who = people.called(&who, ai, &to);
        out.push((from.clone(), json!({ "who": who, "kind": "desk", "from": from, "to": to })));
        from = to;
    }
    let worked = running || truthy(t.get("sessionStarted")) || t.get("runCount").and_then(Value::as_f64).unwrap_or(0.0) > 0.0;
    if worked || !out.is_empty() {
        let mut now = json!({ "who": sits, "kind": "desk", "from": from, "to": Value::Null });
        if let Some((Some(till), _)) = rest(t).filter(|_| !running) {
            now["restsTill"] = till.into();
        }
        out.push((from, now));
    }
    let turns: Vec<&Value> = t.get("guestTurns").and_then(Value::as_array).into_iter().flatten().collect();
    for (key, g) in t.get("guests").and_then(Value::as_object).into_iter().flatten() {
        let mine = |st: &[&str]| turns.iter().rev().find(|x| x.get("key").and_then(Value::as_str) == Some(key) && x.get("status").and_then(Value::as_str).is_some_and(|v| st.contains(&v)));
        let to = match (mine(&["working", "queued"]), g.get("lastTurnEndMs").and_then(Value::as_f64)) {
            (None, Some(ms)) => Value::from(ckanban_core::time::iso(ms)),
            _ => Value::Null,
        };
        let from = s(g.get("firstAt")).unwrap_or_default();
        let mut v = json!({ "who": people.visitor(key, g, &from), "kind": "visit", "from": from, "to": to });
        if let Some(till) = mine(&[HELD]).and_then(|x| s(x.get("restsTill"))) {
            v["restsTill"] = till.into();
        }
        out.push((from, v));
    }
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out.into_iter().map(|(_, v)| v).collect()
}

/// What a card needs of a visitor's turn (the list's `guestTurns`): who, when and how it stands. Its words, files and
/// answer are read with the ticket (`GET .../guests`).
const TURN_ON_CARD: [&str; 13] = ["id", "key", "kind", "ai", "teammate", "avatar", "status", "at", "startedAt", "endedAt", "notePending", "hasAnswer", "restsTill"];

/// A ticket's view in a list: `guestTurns` cut to `TURN_ON_CARD`, and `cut: true` on each so a page knows to read more.
pub fn trim_turns(view: &mut Map<String, Value>) {
    let Some(Value::Array(turns)) = view.get_mut("guestTurns") else { return };
    for t in turns.iter_mut() {
        if let Value::Object(m) = t {
            m.retain(|k, v| TURN_ON_CARD.contains(&k.as_str()) && !v.is_null());
            m.insert("cut".into(), Value::Bool(true));
        }
    }
}
