//! `POST .../run-plan` (the `set_plan` board tool): a run's short live checklist, saved on its ticket as `runPlan`
//! `{items: [{text, state, added?, startedAt?, endedAt?, toolsAt?, tools?}], at, runStartedAt, mark?}`. One list per
//! run: a list written in an earlier run moves to the front of `runPlanHistory` (at most 10, newest first) when the
//! next run writes its own. A list is never cleared when its run ends; the page greys it.
//!
//! Step times: a step gets `startedAt` when it first turns doing and `endedAt` when it turns done or dropped. A step
//! ticked done without ever being doing starts where the previous step ended (`mark.at`), else when the run started.
//! The run's tool time so far (`runTools.ms`, kept by the run loop) is copied into `toolsAt` when a step starts, and
//! `tools` holds what the step's tools took once it ends (by kind, in ms); the rest of its time was the model.

use ckanban_core::time::{iso, parse_date};
use serde_json::{Map, Value, json};

/// The most steps one list holds.
pub const RUN_PLAN_MAX_ITEMS: usize = 20;
/// The longest step text, in characters.
pub const RUN_PLAN_TEXT_MAX: usize = 120;
/// How many earlier runs' lists `runPlanHistory` keeps.
pub const RUN_PLAN_HISTORY_MAX: usize = 10;
/// The states a step can be in.
pub const RUN_PLAN_STATES: [&str; 4] = ["todo", "doing", "done", "dropped"];

const EXAMPLE: &str = r#"like {"items":[{"text":"Read the code","state":"done"},{"text":"Add the route","state":"doing"},{"text":"Write the tests","state":"todo"}]}"#;

/// The steps as sent (`items`), checked: each text one line (spaces squeezed) of at most 120 characters, each state
/// one of todo, doing, done, dropped (todo when left out). Anything else is refused with a short example.
pub fn plan_items(v: Option<&Value>) -> Result<Vec<(String, String)>, String> {
    let Some(Value::Array(list)) = v else { return Err(format!("items must be the whole list of steps, {EXAMPLE}")) };
    if list.is_empty() {
        return Err(format!("items is empty: send at least one step, {EXAMPLE}"));
    }
    if list.len() > RUN_PLAN_MAX_ITEMS {
        return Err(format!("the plan has {} steps; keep it to {RUN_PLAN_MAX_ITEMS} or fewer", list.len()));
    }
    let mut out = Vec::with_capacity(list.len());
    for (i, it) in list.iter().enumerate() {
        let n = i + 1;
        let Some(o) = it.as_object() else { return Err(format!("step {n} must be {{\"text\", \"state\"}}, {EXAMPLE}")) };
        let text = match o.get("text") {
            Some(Value::String(s)) => s.split_whitespace().collect::<Vec<_>>().join(" "),
            _ => return Err(format!("step {n} needs a text, {EXAMPLE}")),
        };
        if text.is_empty() {
            return Err(format!("step {n} has an empty text, {EXAMPLE}"));
        }
        let len = text.chars().count();
        if len > RUN_PLAN_TEXT_MAX {
            return Err(format!("step {n} is {len} characters; keep each step to {RUN_PLAN_TEXT_MAX} or fewer, like \"Add the route\""));
        }
        let state = match o.get("state") {
            None | Some(Value::Null) => "todo".to_string(),
            Some(Value::String(s)) if RUN_PLAN_STATES.contains(&s.trim()) => s.trim().to_string(),
            Some(other) => {
                let shown = other.as_str().map(str::to_string).unwrap_or_else(|| other.to_string());
                return Err(format!("step {n} has state \"{shown}\"; use todo, doing, done or dropped"));
            }
        };
        out.push((text, state));
    }
    Ok(out)
}

/// The change to the ticket's front matter `cur` for a new list `items` written at `at`: `runPlan`, plus
/// `runPlanHistory` when the saved list belongs to another run (its `runStartedAt` differs from the ticket's now).
/// A step is `added` when its text wasn't in this run's first list: it wasn't in the saved list, or was marked added there.
pub fn plan_patch(cur: &Map<String, Value>, items: Vec<(String, String)>, at: &str) -> Map<String, Value> {
    let started = cur.get("runStartedAt").filter(|v| !v.is_null()).cloned().unwrap_or(Value::Null);
    let saved = cur.get("runPlan").and_then(Value::as_object);
    let mut p = Map::new();
    let same_run = saved.filter(|s| s.get("runStartedAt").cloned().unwrap_or(Value::Null) == started);
    if let (Some(old), None) = (saved, same_run) {
        let mut history: Vec<Value> = match cur.get("runPlanHistory") {
            Some(Value::Array(h)) => h.clone(),
            _ => Vec::new(),
        };
        history.insert(0, Value::Object(old.clone()));
        history.truncate(RUN_PLAN_HISTORY_MAX);
        p.insert("runPlanHistory".into(), Value::Array(history));
    }
    // What the saved list of this run says about each text: Some(true) added, Some(false) in the first list.
    let earlier = |text: &str| -> Option<bool> {
        let items = same_run?.get("items")?.as_array()?;
        items
            .iter()
            .filter(|i| i.get("text").and_then(Value::as_str).map(str::trim) == Some(text))
            .map(|i| i.get("added").and_then(Value::as_bool).unwrap_or(false))
            .reduce(|a, b| a && b)
    };
    let saved_items: Vec<&Map<String, Value>> =
        same_run.and_then(|s| s.get("items")?.as_array()).map(|a| a.iter().filter_map(Value::as_object).collect()).unwrap_or_default();
    // The run's tool time so far, when the run loop counts it for this run (Claude runs); None: steps get no split.
    let snap: Option<Map<String, Value>> = cur
        .get("runTools")
        .and_then(Value::as_object)
        .filter(|r| r.get("run").cloned().unwrap_or(Value::Null) == started)
        .map(|r| r.get("ms").and_then(Value::as_object).cloned().unwrap_or_default());
    // Where the previous step ended: the saved mark, else the run's start with no tool time yet.
    let mut mark = same_run.and_then(|s| s.get("mark")?.as_object().cloned()).unwrap_or_else(|| {
        let mut m = Map::new();
        if let Some(s) = started.as_str() {
            m.insert("at".into(), s.into());
        }
        m
    });
    let mut used = vec![false; saved_items.len()];
    let mut list: Vec<Value> = Vec::with_capacity(items.len());
    for (text, state) in items {
        let added = same_run.is_some() && earlier(&text).unwrap_or(true);
        let mut m = json!({ "text": text, "state": state });
        if added {
            m["added"] = Value::Bool(true);
        }
        // The same step as saved before (first unused one with this text), for its times.
        let old = saved_items.iter().enumerate().find(|(i, o)| !used[*i] && o.get("text").and_then(Value::as_str) == Some(text.as_str()));
        let old = old.map(|(i, o)| {
            used[i] = true;
            *o
        });
        step_times(m.as_object_mut().expect("object"), old, &state, at, snap.as_ref(), &mut mark);
        list.push(m);
    }
    let mut plan = json!({ "items": list, "at": at, "runStartedAt": started });
    if mark.contains_key("endAt") || mark.contains_key("tools") {
        plan["mark"] = Value::Object(mark);
    }
    p.insert("runPlan".into(), plan);
    p
}

const TIME_KEYS: [&str; 4] = ["startedAt", "endedAt", "toolsAt", "tools"];

/// One step's times in the new list `m` (state `state`, written at `at`) from the same step saved before (`old`).
/// `snap` is the run's tool time so far (None when it isn't counted); `mark` where the previous step ended (moved on
/// when this one ends).
fn step_times(m: &mut Map<String, Value>, old: Option<&Map<String, Value>>, state: &str, at: &str, snap: Option<&Map<String, Value>>, mark: &mut Map<String, Value>) {
    let old_state = old.and_then(|o| o.get("state")?.as_str()).unwrap_or("todo");
    let keep = |m: &mut Map<String, Value>, keys: &[&str]| {
        for k in keys {
            if let Some(v) = old.and_then(|o| o.get(*k)).filter(|v| !v.is_null()) {
                m.insert((*k).into(), v.clone());
            }
        }
    };
    let ended = |s: &str| matches!(s, "done" | "dropped");
    match state {
        "todo" => {}
        "doing" => {
            if old_state == "todo" || !old.is_some_and(|o| o.contains_key("startedAt")) {
                m.insert("startedAt".into(), at.into());
                if let Some(snap) = snap {
                    m.insert("toolsAt".into(), Value::Object(snap.clone()));
                }
            } else if ended(old_state) {
                // Back on after being ticked: the time keeps counting from its first start, tool time included.
                keep(m, &["startedAt"]);
                let Some(snap) = snap else { return };
                let took = old.and_then(|o| o.get("tools")?.as_object().cloned()).unwrap_or_default();
                let mut base = snap.clone();
                for (k, v) in &took {
                    let left = base.get(k).and_then(Value::as_f64).unwrap_or(0.0) - v.as_f64().unwrap_or(0.0);
                    base.insert(k.clone(), json!(left.max(0.0).round() as u64));
                }
                m.insert("toolsAt".into(), Value::Object(base));
            } else {
                keep(m, &["startedAt", "toolsAt"]);
            }
        }
        _ => {
            if ended(old_state) {
                keep(m, &TIME_KEYS);
                return;
            }
            let began = old.filter(|o| old_state == "doing" && o.contains_key("startedAt"));
            if began.is_none() && state == "dropped" {
                // Dropped before it ever started: no time.
                return;
            }
            let (from, base) = match began {
                Some(o) => (o.get("startedAt").cloned(), o.get("toolsAt").and_then(Value::as_object).cloned().unwrap_or_default()),
                None => (mark.get("at").cloned(), mark.get("tools").and_then(Value::as_object).cloned().unwrap_or_default()),
            };
            let Some(from) = from else { return };
            m.insert("startedAt".into(), from);
            m.insert("endedAt".into(), at.into());
            mark.insert("at".into(), at.into());
            mark.insert("endAt".into(), at.into());
            if let Some(snap) = snap {
                m.insert("tools".into(), Value::Object(tools_between(&base, snap)));
                mark.insert("tools".into(), Value::Object(snap.clone()));
            } else {
                mark.remove("tools");
            }
        }
    }
}

/// The tool time by kind between two counts of the run's tool time (kinds that grew only).
fn tools_between(from: &Map<String, Value>, to: &Map<String, Value>) -> Map<String, Value> {
    let mut out = Map::new();
    for (k, v) in to {
        let d = v.as_f64().unwrap_or(0.0) - from.get(k).and_then(Value::as_f64).unwrap_or(0.0);
        if d >= 1.0 {
            out.insert(k.clone(), json!(d.round() as u64));
        }
    }
    out
}

/// The time a new list is saved under, from the ticket's front matter `cur` and the clock's `now`: `now`, or one
/// millisecond after the run's last card note (`runNoteAt`) when that note has the same time or a later one. Times
/// have millisecond steps, so a list written in the same millisecond as the note before it would otherwise look as
/// old as that note, and the next note would remind the run of a list it had just changed.
pub fn plan_time(cur: &Map<String, Value>, now: &str) -> String {
    match (cur.get("runNoteAt").and_then(Value::as_str).and_then(parse_date), parse_date(now)) {
        (Some(note), Some(t)) if t <= note => iso(note + 1.0),
        _ => now.to_string(),
    }
}

/// The time a card note is saved under (`runNoteAt`): `now`, or the saved list's time when that is later (a list
/// moved one millisecond ahead by `plan_time`), so a note always counts as written at or after the list before it.
pub fn note_time(cur: &Map<String, Value>, now: &str) -> String {
    let at = cur.get("runPlan").and_then(|p| p.get("at")).and_then(Value::as_str);
    match (at.and_then(parse_date), parse_date(now)) {
        (Some(a), Some(t)) if a > t => at.unwrap_or(now).to_string(),
        _ => now.to_string(),
    }
}

/// The line `set_note` adds to its answer when the run's plan looks stale, from the ticket's front matter `cur` as it
/// was before this note and the time `now`: the plan belongs to this run (its `runStartedAt` is the ticket's), has a
/// step still todo or doing, and wasn't written since this run's previous card note (`runNoteAt`, at or after the run
/// started). None on the run's first note, with no plan, or when every step is done or dropped.
pub fn note_reminder(cur: &Map<String, Value>, now: &str) -> Option<String> {
    let started = cur.get("runStartedAt").and_then(Value::as_str);
    let plan = cur.get("runPlan")?.as_object()?;
    if plan.get("runStartedAt").and_then(Value::as_str) != started {
        return None;
    }
    let prev = cur.get("runNoteAt").and_then(Value::as_str)?;
    if started.is_some_and(|s| prev < s) {
        return None;
    }
    let at = plan.get("at").and_then(Value::as_str)?;
    if at > prev {
        return None;
    }
    let items = plan.get("items")?.as_array()?;
    let step = |st: &str| items.iter().find(|i| i.get("state").and_then(Value::as_str) == Some(st)).and_then(|i| i.get("text")?.as_str());
    let (text, role) = match step("doing") {
        Some(t) => (t, "the step on now"),
        None => (step("todo")?, "the next step"),
    };
    Some(format!("Your plan still shows \"{text}\" as {role} (updated {}); call set_plan if a step changed.", age(at, now)))
}

/// How long ago `at` was at `now`, in plain words: "just now", "6 min ago", "2 h ago".
fn age(at: &str, now: &str) -> String {
    let parse = |t: &str| chrono::DateTime::parse_from_rfc3339(t).ok();
    let mins = match (parse(at), parse(now)) {
        (Some(a), Some(n)) => (n - a).num_minutes().max(0),
        _ => 0,
    };
    match mins {
        0 => "just now".into(),
        m if m < 60 => format!("{m} min ago"),
        m => format!("{} h ago", m / 60),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn items(v: Value) -> Result<Vec<(String, String)>, String> {
        plan_items(Some(&v))
    }

    #[test]
    fn items_are_checked() {
        let ok = items(json!([{ "text": "  Read the\n code ", "state": "done" }, { "text": "Add it" }])).unwrap();
        assert_eq!(ok, vec![("Read the code".to_string(), "done".to_string()), ("Add it".to_string(), "todo".to_string())]);
        assert!(plan_items(None).unwrap_err().contains("whole list"));
        assert!(items(json!("x")).unwrap_err().contains("whole list"));
        assert!(items(json!([])).unwrap_err().contains("empty"));
        assert!(items(json!([{ "text": "   " }])).unwrap_err().contains("step 1 has an empty text"));
        assert!(items(json!([{ "state": "todo" }])).unwrap_err().contains("needs a text"));
        assert!(items(json!(["Read the code"])).unwrap_err().contains("step 1 must be"));
        assert!(items(json!([{ "text": "a", "state": "later" }])).unwrap_err().contains("state \"later\"; use todo, doing, done or dropped"));
        assert!(items(json!([{ "text": "a", "state": 3 }])).is_err());
        assert!(items(json!([{ "text": "é".repeat(RUN_PLAN_TEXT_MAX) }])).is_ok());
        assert!(items(json!([{ "text": "a".repeat(RUN_PLAN_TEXT_MAX + 1) }])).unwrap_err().contains("121 characters"));
        let many: Vec<Value> = (0..=RUN_PLAN_MAX_ITEMS).map(|i| json!({ "text": format!("s{i}") })).collect();
        assert!(items(Value::Array(many)).unwrap_err().contains("21 steps"));
        for s in RUN_PLAN_STATES {
            assert!(items(json!([{ "text": "a", "state": s }])).is_ok());
        }
    }

    fn pair(t: &str, s: &str) -> (String, String) {
        (t.into(), s.into())
    }

    /// A plan without its step times and mark, for the tests about the list itself.
    fn bare(plan: &Value) -> Value {
        let mut p = plan.clone();
        p.as_object_mut().unwrap().remove("mark");
        for i in p["items"].as_array_mut().unwrap() {
            for k in TIME_KEYS {
                i.as_object_mut().unwrap().remove(k);
            }
        }
        p
    }

    fn tools(cur: &mut Map<String, Value>, ms: Value) {
        let run = cur.get("runStartedAt").cloned().unwrap_or(Value::Null);
        cur.insert("runTools".into(), json!({ "run": run, "ms": ms }));
    }

    #[test]
    fn steps_get_their_times_and_tool_time() {
        let mut cur = Map::new();
        cur.insert("runStartedAt".into(), "r0".into());
        tools(&mut cur, json!({ "shell": 1000 }));
        cur.extend(plan_patch(&cur, vec![pair("A", "doing"), pair("B", "todo"), pair("C", "todo"), pair("D", "todo")], "t1"));
        assert_eq!(cur["runPlan"]["items"][0], json!({ "text": "A", "state": "doing", "startedAt": "t1", "toolsAt": { "shell": 1000 } }));
        assert_eq!(cur["runPlan"]["items"][1], json!({ "text": "B", "state": "todo" }));
        // A still doing: its start stays.
        tools(&mut cur, json!({ "shell": 3000 }));
        cur.extend(plan_patch(&cur, vec![pair("A", "doing"), pair("B", "todo"), pair("C", "todo"), pair("D", "todo")], "t2"));
        assert_eq!(cur["runPlan"]["items"][0]["startedAt"], json!("t1"));
        // A done, B on: A keeps what its tools took.
        tools(&mut cur, json!({ "shell": 5000, "tests": 60000 }));
        cur.extend(plan_patch(&cur, vec![pair("A", "done"), pair("B", "doing"), pair("C", "todo"), pair("D", "todo")], "t3"));
        assert_eq!(cur["runPlan"]["items"][0], json!({ "text": "A", "state": "done", "startedAt": "t1", "endedAt": "t3", "tools": { "shell": 4000, "tests": 60000 } }));
        assert_eq!(cur["runPlan"]["items"][1]["startedAt"], json!("t3"));
        assert_eq!(cur["runPlan"]["mark"], json!({ "at": "t3", "endAt": "t3", "tools": { "shell": 5000, "tests": 60000 } }));
        // B done, then C ticked done without being doing: it starts where B ended. D dropped unstarted: no time.
        tools(&mut cur, json!({ "shell": 5000, "tests": 60000, "build": 9000 }));
        cur.extend(plan_patch(&cur, vec![pair("A", "done"), pair("B", "done"), pair("C", "todo"), pair("D", "todo")], "t4"));
        tools(&mut cur, json!({ "shell": 7000, "tests": 60000, "build": 9000 }));
        cur.extend(plan_patch(&cur, vec![pair("A", "done"), pair("B", "done"), pair("C", "done"), pair("D", "dropped")], "t5"));
        let it = &cur["runPlan"]["items"];
        assert_eq!(it[1], json!({ "text": "B", "state": "done", "startedAt": "t3", "endedAt": "t4", "tools": { "build": 9000 } }));
        assert_eq!(it[2], json!({ "text": "C", "state": "done", "startedAt": "t4", "endedAt": "t5", "tools": { "shell": 2000 } }));
        assert_eq!(it[3], json!({ "text": "D", "state": "dropped" }));
        // Ticked steps keep their times on later calls.
        cur.extend(plan_patch(&cur, vec![pair("A", "done"), pair("B", "done"), pair("C", "done"), pair("D", "dropped")], "t6"));
        assert_eq!(cur["runPlan"]["items"][0]["endedAt"], json!("t3"));
    }

    #[test]
    fn a_first_step_ticked_at_once_counts_from_the_run_start() {
        let mut cur = Map::new();
        cur.insert("runStartedAt".into(), "r0".into());
        // Tool counts of an earlier run are not this run's.
        cur.insert("runTools".into(), json!({ "run": "old", "ms": { "shell": 5000 } }));
        let p = plan_patch(&cur, vec![pair("A", "done")], "t1");
        assert_eq!(p["runPlan"]["items"][0], json!({ "text": "A", "state": "done", "startedAt": "r0", "endedAt": "t1" }));
        tools(&mut cur, json!({}));
        let p = plan_patch(&cur, vec![pair("A", "done")], "t1");
        assert_eq!(p["runPlan"]["items"][0]["tools"], json!({}));
        // With no run, a step ticked at once has nothing to count from.
        let p = plan_patch(&Map::new(), vec![pair("A", "done")], "t1");
        assert_eq!(p["runPlan"]["items"][0], json!({ "text": "A", "state": "done" }));
    }

    #[test]
    fn a_step_back_on_keeps_counting_from_its_first_start() {
        let mut cur = Map::new();
        cur.insert("runStartedAt".into(), "r0".into());
        tools(&mut cur, json!({ "build": 1000 }));
        cur.extend(plan_patch(&cur, vec![pair("A", "doing")], "t1"));
        tools(&mut cur, json!({ "build": 4000 }));
        cur.extend(plan_patch(&cur, vec![pair("A", "done")], "t2"));
        tools(&mut cur, json!({ "build": 6000 }));
        cur.extend(plan_patch(&cur, vec![pair("A", "doing")], "t3"));
        // Its first 3 s of builds still count: the base is now minus what it took.
        assert_eq!(cur["runPlan"]["items"][0], json!({ "text": "A", "state": "doing", "startedAt": "t1", "toolsAt": { "build": 3000 } }));
        cur.extend(plan_patch(&cur, vec![pair("A", "done")], "t4"));
        assert_eq!(cur["runPlan"]["items"][0]["endedAt"], json!("t4"));
        // Back to todo: no time.
        cur.extend(plan_patch(&cur, vec![pair("A", "todo")], "t5"));
        assert_eq!(cur["runPlan"]["items"][0], json!({ "text": "A", "state": "todo" }));
    }

    #[test]
    fn first_list_then_added_steps() {
        let mut cur = Map::new();
        cur.insert("runStartedAt".into(), "2026-12-13T01:00:00.000Z".into());
        let p = plan_patch(&cur, vec![pair("A", "doing"), pair("B", "todo")], "t1");
        assert!(!p.contains_key("runPlanHistory"));
        assert_eq!(bare(&p["runPlan"]), json!({ "items": [{ "text": "A", "state": "doing" }, { "text": "B", "state": "todo" }], "at": "t1", "runStartedAt": "2026-12-13T01:00:00.000Z" }));
        cur.extend(p);
        let p = plan_patch(&cur, vec![pair("A", "done"), pair("C", "doing"), pair("B", "todo")], "t2");
        assert_eq!(bare(&p["runPlan"])["items"], json!([{ "text": "A", "state": "done" }, { "text": "C", "state": "doing", "added": true }, { "text": "B", "state": "todo" }]));
        cur.extend(p);
        // C stays added in the next call of the same run.
        let p = plan_patch(&cur, vec![pair("A", "done"), pair("C", "done"), pair("B", "dropped")], "t3");
        assert_eq!(bare(&p["runPlan"])["items"][1], json!({ "text": "C", "state": "done", "added": true }));
        assert!(!p.contains_key("runPlanHistory"));
    }

    #[test]
    fn a_new_run_moves_the_old_list_to_history() {
        let mut cur = Map::new();
        cur.insert("runStartedAt".into(), "r1".into());
        cur.extend(plan_patch(&cur, vec![pair("A", "done")], "t1"));
        // The run ended: runStartedAt cleared, the list stays as it was.
        cur.insert("runStartedAt".into(), Value::Null);
        cur.insert("runStartedAt".into(), "r2".into());
        let p = plan_patch(&cur, vec![pair("A", "todo"), pair("B", "todo")], "t2");
        assert_eq!(bare(&p["runPlanHistory"][0]), json!({ "items": [{ "text": "A", "state": "done" }], "at": "t1", "runStartedAt": "r1" }));
        assert_eq!(p["runPlan"]["items"], json!([{ "text": "A", "state": "todo" }, { "text": "B", "state": "todo" }]));
        assert_eq!(p["runPlan"]["runStartedAt"], json!("r2"));
        // History keeps the newest 10.
        let old: Vec<Value> = (0..RUN_PLAN_HISTORY_MAX).map(|i| json!({ "items": [], "at": format!("h{i}"), "runStartedAt": null })).collect();
        cur.insert("runPlanHistory".into(), Value::Array(old));
        let p = plan_patch(&cur, vec![pair("X", "todo")], "t3");
        let h = p["runPlanHistory"].as_array().unwrap();
        assert_eq!(h.len(), RUN_PLAN_HISTORY_MAX);
        assert_eq!(h[0]["at"], json!("t1"));
        assert_eq!(h[RUN_PLAN_HISTORY_MAX - 1]["at"], json!("h8"));
    }

    #[test]
    fn no_run_on_both_sides_is_the_same_list() {
        let mut cur = Map::new();
        cur.extend(plan_patch(&cur, vec![pair("A", "todo")], "t1"));
        assert_eq!(cur["runPlan"]["runStartedAt"], Value::Null);
        let p = plan_patch(&cur, vec![pair("A", "done"), pair("B", "todo")], "t2");
        assert!(!p.contains_key("runPlanHistory"));
        assert_eq!(p["runPlan"]["items"][1]["added"], json!(true));
    }

    fn note_cur(plan_at: &str, note_at: Option<&str>, states: &[&str]) -> Map<String, Value> {
        let mut cur = Map::new();
        cur.insert("runStartedAt".into(), "2026-12-13T06:00:00.000Z".into());
        let items: Vec<(String, String)> = states.iter().enumerate().map(|(i, s)| (format!("Step {}", i + 1), s.to_string())).collect();
        cur.extend(plan_patch(&cur, items, plan_at));
        if let Some(n) = note_at {
            cur.insert("runNoteAt".into(), n.into());
        }
        cur
    }

    const NOW: &str = "2026-12-13T06:07:30.000Z";

    #[test]
    fn note_reminder_fires_for_a_stale_plan() {
        let cur = note_cur("2026-12-13T06:01:00.000Z", Some("2026-12-13T06:03:00.000Z"), &["done", "doing", "todo"]);
        assert_eq!(note_reminder(&cur, NOW).unwrap(), "Your plan still shows \"Step 2\" as the step on now (updated 6 min ago); call set_plan if a step changed.");
        // No step doing: the first todo one; the plan written at the same moment as the note still counts as not changed since.
        let cur = note_cur("2026-12-13T06:03:00.000Z", Some("2026-12-13T06:03:00.000Z"), &["done", "todo", "todo"]);
        assert_eq!(note_reminder(&cur, NOW).unwrap(), "Your plan still shows \"Step 2\" as the next step (updated 4 min ago); call set_plan if a step changed.");
        assert!(note_reminder(&cur, "2026-12-13T06:03:20.000Z").unwrap().contains("(updated just now)"));
        assert!(note_reminder(&cur, "2026-12-13T08:10:00.000Z").unwrap().contains("(updated 2 h ago)"));
    }

    #[test]
    fn note_reminder_stays_quiet() {
        // The run's first note.
        assert_eq!(note_reminder(&note_cur("2026-12-13T06:01:00.000Z", None, &["doing"]), NOW), None);
        // The previous note was from an earlier run.
        assert_eq!(note_reminder(&note_cur("2026-12-13T06:01:00.000Z", Some("2026-12-13T05:00:00.000Z"), &["doing"]), NOW), None);
        // The plan changed after the previous note.
        assert_eq!(note_reminder(&note_cur("2026-12-13T06:04:00.000Z", Some("2026-12-13T06:03:00.000Z"), &["doing"]), NOW), None);
        // Every step done or dropped.
        assert_eq!(note_reminder(&note_cur("2026-12-13T06:01:00.000Z", Some("2026-12-13T06:03:00.000Z"), &["done", "dropped"]), NOW), None);
        // No plan.
        let mut cur = note_cur("2026-12-13T06:01:00.000Z", Some("2026-12-13T06:03:00.000Z"), &["doing"]);
        cur.remove("runPlan");
        assert_eq!(note_reminder(&cur, NOW), None);
        // The saved plan belongs to an earlier run.
        let mut cur = note_cur("2026-12-13T06:01:00.000Z", Some("2026-12-13T06:03:00.000Z"), &["doing"]);
        cur.insert("runStartedAt".into(), "2026-12-13T06:02:00.000Z".into());
        assert_eq!(note_reminder(&cur, NOW), None);
    }

    /// The two writes as the routes do them, in one ticket's front matter: `set_plan` and `set_note` at the clock's `now`.
    fn write_plan(cur: &mut Map<String, Value>, now: &str, states: &[&str]) {
        let items: Vec<(String, String)> = states.iter().enumerate().map(|(i, s)| (format!("Step {}", i + 1), s.to_string())).collect();
        let at = plan_time(cur, now);
        let p = plan_patch(cur, items, &at);
        cur.extend(p);
    }

    fn write_note(cur: &mut Map<String, Value>, now: &str) -> Option<String> {
        let reminder = note_reminder(cur, now);
        let at = note_time(cur, now);
        cur.insert("runNoteAt".into(), at.into());
        reminder
    }

    fn run_cur() -> Map<String, Value> {
        let mut cur = Map::new();
        cur.insert("runStartedAt".into(), "2026-12-13T06:00:00.000Z".into());
        cur
    }

    const T: &str = "2026-12-13T06:05:00.123Z";

    #[test]
    fn a_plan_written_in_the_same_millisecond_after_a_note_counts_as_changed() {
        let mut cur = run_cur();
        assert_eq!(write_note(&mut cur, "2026-12-13T06:01:00.000Z"), None);
        write_plan(&mut cur, "2026-12-13T06:02:00.000Z", &["doing", "todo"]);
        // Note, then a new plan, both in millisecond T.
        assert_eq!(write_note(&mut cur, T), None);
        write_plan(&mut cur, T, &["done", "doing"]);
        assert_eq!(cur["runPlan"]["at"], json!("2026-12-13T06:05:00.124Z"));
        // The next note, still in T: the plan changed since the previous note, so no reminder.
        assert_eq!(write_note(&mut cur, T), None);
        assert_eq!(cur["runNoteAt"], json!("2026-12-13T06:05:00.124Z"));
        // A repeated note with no plan change since does remind, in the same millisecond and later.
        assert_eq!(write_note(&mut cur, T).unwrap(), "Your plan still shows \"Step 2\" as the step on now (updated just now); call set_plan if a step changed.");
        assert!(write_note(&mut cur, "2026-12-13T06:05:00.125Z").is_some());
    }

    #[test]
    fn a_note_written_in_the_same_millisecond_after_a_plan_still_reminds_next_time() {
        let mut cur = run_cur();
        assert_eq!(write_note(&mut cur, "2026-12-13T06:01:00.000Z"), None);
        // Plan, then a note, both in millisecond T: the plan changed since the first note.
        write_plan(&mut cur, T, &["doing", "todo"]);
        assert_eq!(cur["runPlan"]["at"], json!(T));
        assert_eq!(write_note(&mut cur, T), None);
        assert_eq!(cur["runNoteAt"], json!(T));
        // Nothing changed since that note: the next note reminds, in the same millisecond and later.
        assert!(write_note(&mut cur, T).unwrap().contains("\"Step 1\" as the step on now"));
        assert!(write_note(&mut cur, "2026-12-13T06:09:01.000Z").unwrap().contains("(updated 4 min ago)"));
    }

    #[test]
    fn ordinary_times_are_kept_as_the_clock_gives_them() {
        let mut cur = run_cur();
        // No note yet: the plan keeps the clock's time.
        write_plan(&mut cur, "2026-12-13T06:01:00.000Z", &["doing"]);
        assert_eq!(cur["runPlan"]["at"], json!("2026-12-13T06:01:00.000Z"));
        assert_eq!(write_note(&mut cur, "2026-12-13T06:02:00.000Z"), None);
        assert_eq!(cur["runNoteAt"], json!("2026-12-13T06:02:00.000Z"));
        write_plan(&mut cur, "2026-12-13T06:03:00.000Z", &["done", "doing"]);
        assert_eq!(cur["runPlan"]["at"], json!("2026-12-13T06:03:00.000Z"));
        assert_eq!(write_note(&mut cur, "2026-12-13T06:04:00.000Z"), None);
        assert!(write_note(&mut cur, "2026-12-13T06:05:00.000Z").is_some());
        // A list older than the clock leaves the note's time alone.
        assert_eq!(note_time(&cur, "2026-12-13T06:06:00.000Z"), "2026-12-13T06:06:00.000Z");
        // Unreadable saved times never move the clock's time.
        cur.insert("runNoteAt".into(), "soon".into());
        assert_eq!(plan_time(&cur, T), T);
    }
}
