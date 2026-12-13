//! `POST .../run-plan` (the `set_plan` board tool): a run's short live checklist, saved on its ticket as `runPlan`
//! `{items: [{text, state, added?}], at, runStartedAt}`. One list per run: a list written in an earlier run moves to
//! the front of `runPlanHistory` (at most 10, newest first) when the next run writes its own. A list is never cleared
//! when its run ends; the page greys it.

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
    let list: Vec<Value> = items
        .into_iter()
        .map(|(text, state)| {
            let added = same_run.is_some() && earlier(&text).unwrap_or(true);
            let mut m = json!({ "text": text, "state": state });
            if added {
                m["added"] = Value::Bool(true);
            }
            m
        })
        .collect();
    p.insert("runPlan".into(), json!({ "items": list, "at": at, "runStartedAt": started }));
    p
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

    #[test]
    fn first_list_then_added_steps() {
        let mut cur = Map::new();
        cur.insert("runStartedAt".into(), "2026-12-13T01:00:00.000Z".into());
        let p = plan_patch(&cur, vec![pair("A", "doing"), pair("B", "todo")], "t1");
        assert!(!p.contains_key("runPlanHistory"));
        assert_eq!(p["runPlan"], json!({ "items": [{ "text": "A", "state": "doing" }, { "text": "B", "state": "todo" }], "at": "t1", "runStartedAt": "2026-12-13T01:00:00.000Z" }));
        cur.extend(p);
        let p = plan_patch(&cur, vec![pair("A", "done"), pair("C", "doing"), pair("B", "todo")], "t2");
        assert_eq!(p["runPlan"]["items"], json!([{ "text": "A", "state": "done" }, { "text": "C", "state": "doing", "added": true }, { "text": "B", "state": "todo" }]));
        cur.extend(p);
        // C stays added in the next call of the same run.
        let p = plan_patch(&cur, vec![pair("A", "done"), pair("C", "done"), pair("B", "dropped")], "t3");
        assert_eq!(p["runPlan"]["items"][1], json!({ "text": "C", "state": "done", "added": true }));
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
        assert_eq!(p["runPlanHistory"], json!([{ "items": [{ "text": "A", "state": "done" }], "at": "t1", "runStartedAt": "r1" }]));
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
}
