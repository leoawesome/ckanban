//! Sub-agent and workflow rows in the common chat format, settled for the chat view: a row still "running" after its
//! run is gone and quiet for a minute is shown as stopped. Works on the common format only (any provider's rows).

use serde_json::{Value, json};

use super::{Obj, js};

/// `Date.parse(String(v))` for a JSON value; None is NaN.
pub fn date_parse(v: Option<&Value>) -> Option<f64> {
    match v {
        Some(Value::String(s)) => ckanban_core::time::parse_date(s),
        None => None,
        Some(v) => ckanban_core::time::parse_date(&js::string(v)),
    }
}


/// No word from a running agent for this long while the ticket isn't running: it was cut off.
pub const AGENT_STALE_MS: f64 = 60_000.0;

/// Shown as stopped instead of spinning forever once its run is gone and it went quiet.
pub fn settle_agent(a: &Obj, run_active: bool, now_ms: f64) -> Obj {
    if a.get("status").and_then(Value::as_str) != Some("running") || run_active {
        return a.clone();
    }
    if let Some(last) = date_parse(a.get("updatedAt"))
        && now_ms - last < AGENT_STALE_MS
    {
        return a.clone();
    }
    let mut out = a.clone();
    out.insert("status".into(), json!("stopped"));
    out.insert("current".into(), Value::Null);
    out
}

/// Steps a chat row gets up front; the rest load on "show all".
pub const AGENT_STEP_TAIL: usize = 20;

/// No word from a running workflow for this long while the ticket isn't running: it was cut off.
pub const WORKFLOW_STALE_MS: f64 = 60_000.0;

/// Shown as stopped instead of spinning forever once its run is gone and it went quiet.
pub fn settle_workflow(w: &Obj, run_active: bool, now_ms: f64) -> Obj {
    if st(w) != "running" || run_active {
        return w.clone();
    }
    if let Some(last) = date_parse(w.get("updatedAt"))
        && now_ms - last < WORKFLOW_STALE_MS
    {
        return w.clone();
    }
    let mut out = w.clone();
    out.insert("status".into(), json!("stopped"));
    let agents = w.get("agents").and_then(Value::as_array).cloned().unwrap_or_default();
    let agents = agents
        .into_iter()
        .map(|a| match a {
            Value::Object(mut o) if st(&o) == "running" || st(&o) == "waiting" => {
                o.insert("status".into(), json!("stopped"));
                o.insert("current".into(), Value::Null);
                Value::Object(o)
            }
            other => other,
        })
        .collect();
    out.insert("agents".into(), Value::Array(agents));
    out
}


fn st(a: &Obj) -> &str {
    a.get("status").and_then(Value::as_str).unwrap_or("")
}
