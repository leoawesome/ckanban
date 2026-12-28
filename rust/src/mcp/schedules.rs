//! Schedules, one-time jobs, and changing or deleting an automation (src/mcp/schedule-tools.ts). propose_helper_rule, listed among them, runs on Bun.

use serde_json::{Map, Value, json};

use super::client::{R, err};
use super::js::{self, arr, get, s, sh, t};
use super::tickets::parse_mode;
use super::{Ctx, opt_str, req_str, tags_list};

pub async fn run(name: &str, a: &Value, cx: &Ctx) -> Option<R<String>> {
    Some(match name {
        "list_schedules" => list_schedules(a, cx).await,
        "create_schedule" => create_schedule(a, cx).await,
        "update_schedule" => update_schedule(a, cx).await,
        "delete_schedule" => delete_schedule(a, cx).await,
        "run_schedule" => run_schedule(a, cx).await,
        "schedule_history" => schedule_history(a, cx).await,
        "schedule_job" => schedule_job(a, cx).await,
        "list_jobs" => list_jobs(a, cx).await,
        "update_job" => update_job(a, cx).await,
        "cancel_job" => cancel_job(a, cx).await,
        "run_job_now" => run_job_now(a, cx).await,
        "update_automation" => update_automation(a, cx).await,
        "delete_automation" => delete_automation(a, cx).await,
        _ => return None,
    })
}

/// An automation's saved values as they were, exact, so the caller can put them back.
fn automation_values(l: &Value) -> String {
    let mut fields = Map::new();
    for k in ["name", "enabled", "everyMinutes", "column", "autoStart", "askClaude", "service", "partOf"] {
        fields.insert(k.into(), get(l, k).cloned().unwrap_or(Value::Null));
    }
    // By name, as propose_automation takes them.
    fields.insert("connections".into(), arr(l, "passViews").iter().map(|p| json!(sh(p, "name"))).collect());
    let text = |k: &str| s(l, k).unwrap_or("(none)");
    format!("{}\n\ninstructions:\n{}\n\ncheck script:\n{}", Value::Object(fields), text("instructions"), text("script"))
}

async fn update_automation(a: &Value, cx: &Ctx) -> R<String> {
    let id = js::trim(req_str(a, "id")?);
    let mut patch = Map::new();
    for k in ["name", "instructions", "column", "script"] {
        let Some(v) = get(a, k) else { continue };
        let Some(v) = v.as_str() else { return err(format!("{k} must be a string")) };
        patch.insert(k.into(), json!(v));
    }
    for k in ["enabled", "autoStart"] {
        let Some(v) = get(a, k) else { continue };
        let Some(v) = v.as_bool() else { return err(format!("{k} must be true or false")) };
        patch.insert(k.into(), json!(v));
    }
    if let Some(v) = get(a, "everyMinutes") {
        if !v.is_number() {
            return err("everyMinutes must be a number");
        }
        patch.insert("everyMinutes".into(), v.clone());
    }
    if let Some(v) = get(a, "askClaude") {
        let fits = v.as_object().is_some_and(|o| !o.is_empty() && o.iter().all(|(k, v)| (k == "on" && v.is_boolean()) || (k == "prompt" && v.is_string())));
        if !fits {
            return err("askClaude must be {on: true or false, prompt: \"...\"} (either or both)");
        }
        patch.insert("askClaude".into(), v.clone());
    }
    if js::has(a, "passes") {
        return err("the connections and saved keys of an automation are for the user only (Automations on the board): leave passes out");
    }
    if patch.is_empty() {
        return err("nothing to change: pass name, instructions, everyMinutes, enabled, column, autoStart, askClaude or script");
    }
    let slug = cx.slug(a).await?;
    let l = cx.client.update_automation(&slug, id, &Value::Object(patch), cx.run_env()).await?;
    let old = get(&l, "previous").cloned().unwrap_or(Value::Null);
    Ok(format!(
        "Changed the automation on board {slug}. Now: {}\nRead it back with list_automations (id {id}), and say in your reply what you changed.\n\nBefore this change (to undo it, pass these values again):\n{}",
        super::reads::automation_line(&l),
        automation_values(&old)
    ))
}

async fn delete_automation(a: &Value, cx: &Ctx) -> R<String> {
    let id = js::trim(req_str(a, "id")?);
    let slug = cx.slug(a).await?;
    let gone = cx.client.delete_automation(&slug, id, cx.run_env()).await?;
    let old = get(&gone, "previous").cloned().unwrap_or(Value::Null);
    Ok(format!(
        "Deleted the automation {id} \"{}\" on board {slug}. The tickets it made stay. Say in your reply that you deleted it.\n\nWhat it was (propose_automation with these values brings it back once the user saves the card; it then starts with a clean memory):\n{}",
        sh(&old, "name"),
        automation_values(&old)
    ))
}

/// scheduleLine.
fn schedule_line(sc: &Value) -> String {
    let mut state = vec![if t(sc, "enabled") { "active" } else { "paused" }];
    if t(sc, "active") {
        state.push("running");
    }
    let mut bits = vec![format!("{}  [{}]  {}: {} ({})", sh(sc, "id"), state.join(", "), sh(sc, "name"), sh(sc, "summary"), sh(sc, "cron"))];
    if t(sc, "enabled") && t(sc, "nextRunAt") {
        bits.push(format!("next {}", js::local_time_of(get(sc, "nextRunAt"))));
    }
    if t(sc, "lastFiredAt") {
        bits.push(format!("last ticket {}", js::local_time_of(get(sc, "lastFiredAt"))));
    }
    if t(sc, "lastError") {
        bits.push(format!("last run failed to start: {}", sh(sc, "lastError")));
    }
    if t(sc, "quiet") {
        bits.push("quiet when nothing needs the user".into());
    }
    if t(sc, "teammate") {
        let gone = if t(sc, "teammateGone") { " (no longer exists: it doesn't run)".to_string() } else { String::new() };
        let ai = get(sc, "teammateAi").filter(|x| js::truthy(Some(x))).map(runs_on_words).map(|w| format!(" on {w}")).unwrap_or_default();
        // `teammate` may be a permanent id, which says nothing to an AI.
        let who = if t(sc, "teammateHandle") { format!("@{}", sh(sc, "teammateHandle")) } else { "a teammate".into() };
        bits.push(format!("runs as {who}{gone}{ai}"));
    } else if t(sc, "provider") || t(sc, "effort") {
        let w = runs_on_words(sc);
        bits.push(format!("runs on {w}"));
    } else if t(sc, "model") {
        bits.push(format!("model {}", sh(sc, "model")));
    }
    if js::len(sc, "browsers") > 0 {
        let picks: Vec<String> = arr(sc, "browsers")
            .iter()
            .map(|p| match s(p, "kind") {
                Some("ask") => "ask which Chrome".to_string(),
                Some("any") => "any board browser".to_string(),
                Some("board") => format!("board browser {}", sh(p, "id")),
                _ => format!("Chrome {}", sh(p, "id")),
            })
            .collect();
        bits.push(format!("its tickets use {}", picks.join(", ")));
    }
    if t(sc, "partOf") {
        let title = if t(sc, "partOfTitle") { format!(" \"{}\"", sh(sc, "partOfTitle")) } else { " (ticket not found: runs get their own card)".into() };
        bits.push(format!("each run is a task of {}{title}", sh(sc, "partOf")));
    }
    bits.join("; ")
}

/// "codex gpt-6.1-sol, effort high": an AI, its model and effort as a schedule or its teammate names them.
fn runs_on_words(v: &Value) -> String {
    let mut w = s(v, "provider").filter(|p| !p.is_empty()).unwrap_or("claude").to_string();
    if t(v, "model") {
        w.push_str(&format!(" {}", sh(v, "model")));
    }
    if t(v, "effort") {
        w.push_str(&format!(", effort {}", sh(v, "effort")));
    }
    w
}

/// scheduleText.
fn schedule_text(sc: &Value) -> String {
    let mut lines = vec![
        schedule_line(sc),
        format!("ticket title: {}", sh(sc, "title")),
        format!("mode: {}, skip while previous runs: {}", sh(sc, "mode"), if t(sc, "skipIfRunning") { "yes" } else { "no" }),
    ];
    if js::len(sc, "tags") > 0 {
        lines.push(format!("tags: {}", arr(sc, "tags").iter().map(|x| js::show(Some(x))).collect::<Vec<_>>().join(", ")));
    }
    lines.push(String::new());
    let body = s(sc, "body").map(js::trim).unwrap_or("");
    lines.push(if body.is_empty() { "(no prompt)".into() } else { body.to_string() });
    lines.join("\n")
}

/// historyLine.
fn history_line(e: &Value) -> String {
    let tk = get(e, "ticket").filter(|x| js::truthy(Some(x)));
    let tline = tk.map(|tk| {
        let state = if t(tk, "running") {
            "running".to_string()
        } else {
            ["status", "outcome"].iter().filter(|k| t(tk, k)).map(|k| sh(tk, k)).collect::<Vec<_>>().join(", ")
        };
        format!("{} \"{}\" [{state}]", sh(tk, "id"), sh(tk, "title"))
    });
    let at = js::local_time_of(get(e, "at"));
    let kind = s(e, "kind").unwrap_or("");
    let by = get(e, "by").filter(|b| js::truthy(Some(b)));
    let by_ticket = by.filter(|b| b.as_str() != Some("user")).map(|b| sh(b, "ticketId"));
    let run_by = if kind != "edited" { by_ticket.as_ref().map(|t| format!(" by ticket {t}")).unwrap_or_default() } else { String::new() };
    match kind {
        "fired" => {
            let what = tline.unwrap_or_else(|| format!("{} (deleted)", sh(e, "ticketId")));
            let note = if t(e, "note") { format!(" ({})", sh(e, "note")) } else { String::new() };
            format!("{at}  fired ({}{run_by}): {what}{note}", sh(e, "trigger"))
        }
        "skipped" => format!("{at}  skipped ({}{run_by}): previous ticket {} still queued or running", sh(e, "trigger"), js::sh_or_empty(e, "ticketId")),
        "error" => format!("{at}  could not create the ticket ({}{run_by}): {}", sh(e, "trigger"), sh(e, "message")),
        "quiet" => format!("{at}  checked, nothing new: {}", js::sh_or_empty(e, "summary")),
        _ => {
            let who = match (by_ticket, by.and_then(|b| s(b, "board"))) {
                (None, _) => "the user".to_string(),
                (Some(t), Some(b)) => format!("ticket {t} on board {b}"),
                (Some(t), None) => format!("ticket {t}"),
            };
            let fields = if js::len(e, "fields") > 0 {
                format!(" {}", arr(e, "fields").iter().map(|x| js::show(Some(x))).collect::<Vec<_>>().join(", "))
            } else {
                String::new()
            };
            let prev = get(e, "previous")
                .and_then(Value::as_object)
                .map(|o| {
                    // Object.entries keeps the daemon's key order; serde_json sorts them, so put them back in the order
                    // the daemon writes them (title, body, cron).
                    let mut keys: Vec<&String> = o.keys().collect();
                    let rank = |k: &str| ["title", "body", "cron"].iter().position(|x| *x == k).unwrap_or(3);
                    keys.sort_by_key(|k| rank(k));
                    keys.iter()
                        .map(|k| format!("\n    previous {k}: {}", js::slice(&js::squash_space(&js::show(o.get(*k))), 0, Some(300))))
                        .collect::<String>()
                })
                .unwrap_or_default();
            format!("{at}  {}{fields} by {who}{prev}", sh(e, "action"))
        }
    }
}

/// scheduleInput: the fields to send; `partial` for an update.
fn schedule_input(a: &Value, partial: bool) -> R<Map<String, Value>> {
    let mut out = Map::new();
    for k in ["name", "title", "body", "cron"] {
        match s(a, k) {
            Some(v) => {
                out.insert(k.into(), json!(v));
            }
            None if !partial && k != "body" => return err(format!("{k} is required")),
            None => {}
        }
    }
    if js::has(a, "mode") {
        out.insert("mode".into(), json!(parse_mode(get(a, "mode"))?));
    }
    // Who runs it: model, then a teammate or an AI with its effort ("" clears one).
    for k in ["model", "teammate", "provider", "effort"] {
        if let Some(m) = get(a, k) {
            let Some(m) = m.as_str() else { return err(format!("{k} must be a string")) };
            let m = js::trim(m);
            let m = if k == "teammate" { m.trim_start_matches('@') } else { m };
            out.insert(k.into(), if m.is_empty() { Value::Null } else { json!(m) });
        }
    }
    if let Some(p) = get(a, "partOf") {
        if !p.is_null() && !p.is_string() {
            return err("partOf must be a ticket id, or \"\" to clear it");
        }
        let p = js::trim(p.as_str().unwrap_or(""));
        out.insert("partOf".into(), if p.is_empty() { Value::Null } else { json!(p) });
    }
    // `chrome` is the short way to pick one of the user's Chromes; `browsers` the whole list, as on a ticket.
    match (get(a, "chrome"), get(a, "browsers")) {
        (Some(_), Some(_)) => return err("pass chrome or browsers, not both"),
        (Some(c), None) => {
            let Some(c) = c.as_str() else { return err("chrome must be a Chrome's deviceId, \"ask\", or \"\" to clear it") };
            let c = js::trim(c);
            let picks = match c {
                "" => Value::Null,
                "ask" => json!([{ "kind": "ask" }]),
                id => json!([{ "kind": "chrome", "id": id }]),
            };
            out.insert("browsers".into(), picks);
        }
        (None, Some(b)) => {
            if !b.is_null() && !b.is_array() {
                return err("browsers must be a list of board browser ids or {kind, id, note}, or [] to clear it");
            }
            out.insert("browsers".into(), b.clone());
        }
        (None, None) => {}
    }
    for k in ["enabled", "skipIfRunning", "quiet"] {
        let Some(v) = get(a, k) else { continue };
        let Some(b) = v.as_bool() else { return err(format!("{k} must be true or false")) };
        out.insert(k.into(), json!(b));
    }
    if let Some(tags) = tags_list(a, "tags")? {
        out.insert("tags".into(), json!(tags));
    }
    Ok(out)
}

async fn list_schedules(a: &Value, cx: &Ctx) -> R<String> {
    let slug = cx.slug(a).await?;
    let ss = cx.client.list_schedules(&slug).await?;
    let ss = ss.as_array().cloned().unwrap_or_default();
    if ss.is_empty() {
        return Ok(format!("Board {slug} has no schedules."));
    }
    Ok(format!("Schedules on board {slug}:\n{}", ss.iter().map(schedule_line).collect::<Vec<_>>().join("\n")))
}

async fn create_schedule(a: &Value, cx: &Ctx) -> R<String> {
    let slug = cx.slug(a).await?;
    let input = schedule_input(a, false)?;
    let sc = cx.client.create_schedule(&slug, &Value::Object(input), cx.run_env()).await?;
    let p = cx.client.cron_preview(&sh(&sc, "cron")).await.ok();
    let next = p.as_ref().map(|p| arr(p, "next")).filter(|n| !n.is_empty()).map_or(String::new(), |n| {
        format!("\nNext runs: {}", n.iter().map(|x| js::local_time_of(Some(x))).collect::<Vec<_>>().join(", "))
    });
    Ok(format!(
        "Created schedule {} on board {slug}: {}, {} ({}), {} mode.{next}\nThe user can see, pause or edit it in the board's Schedules dialog.",
        sh(&sc, "id"),
        sh(&sc, "name"),
        sh(&sc, "summary"),
        sh(&sc, "cron"),
        sh(&sc, "mode")
    ))
}

async fn update_schedule(a: &Value, cx: &Ctx) -> R<String> {
    let slug = cx.slug(a).await?;
    let patch = schedule_input(a, true)?;
    if patch.is_empty() {
        return err("nothing to change: pass name, title, body, cron, mode, enabled, skipIfRunning, tags, quiet, model, partOf, chrome or browsers");
    }
    let sc = cx.client.update_schedule(&slug, req_str(a, "id")?, &Value::Object(patch), cx.run_env()).await?;
    Ok(format!("Updated: {}", schedule_line(&sc)))
}

async fn delete_schedule(a: &Value, cx: &Ctx) -> R<String> {
    let id = req_str(a, "id")?;
    let slug = cx.slug(a).await?;
    // Its name for the answer, read while it is still there.
    let all = cx.client.list_schedules(&slug).await?;
    let Some(sc) = all.as_array().and_then(|x| x.iter().find(|x| s(x, "id") == Some(id))) else {
        return err(format!("no schedule {id} on board {slug}. Check list_schedules."));
    };
    cx.client.delete_schedule(&slug, id, cx.run_env()).await?;
    Ok(format!("Deleted schedule {id} \"{}\" ({}). The tickets it created stay.", sh(sc, "name"), sh(sc, "summary")))
}

async fn run_schedule(a: &Value, cx: &Ctx) -> R<String> {
    let slug = cx.slug(a).await?;
    let r = cx.client.run_schedule(&slug, req_str(a, "id")?, &cx.caller()).await?;
    let entry = get(&r, "entry").cloned().unwrap_or(Value::Null);
    match s(&entry, "kind") {
        Some("fired") => Ok(format!("Started: created ticket {}, your teammate is working on it.", sh(&entry, "ticketId"))),
        Some("skipped") => Ok(format!(
            "Skipped: the previous ticket {} from this schedule is still queued or running.",
            js::sh_or_empty(&entry, "ticketId")
        )),
        _ => err(format!("could not create the ticket: {}", sh(&entry, "message"))),
    }
}

async fn schedule_history(a: &Value, cx: &Ctx) -> R<String> {
    let slug = cx.slug(a).await?;
    let id = req_str(a, "id")?;
    let (all, h) = tokio::join!(cx.client.list_schedules(&slug), cx.client.schedule_history(&slug, id));
    let all = all?;
    let h = h?;
    let sc = all.as_array().and_then(|x| x.iter().find(|x| s(x, "id") == Some(id)));
    // Math.max(1, Math.min(100, Number(args.limit) || 20)).
    let limit = match get(a, "limit").map(js_number) {
        Some(n) if n != 0.0 && !n.is_nan() => n.min(100.0).max(1.0),
        _ => 20.0,
    };
    let entries = h.as_array().cloned().unwrap_or_default();
    let take = if limit.is_finite() { limit.trunc().max(0.0) as usize } else { entries.len() };
    // slice(0, 1.5) takes 1: slice truncates its end.
    let lines: Vec<String> = entries.iter().take(take).map(history_line).collect();
    let head = sc.map_or_else(|| format!("Schedule {id}"), schedule_text);
    Ok(format!("{head}\n\nHistory:\n{}", if lines.is_empty() { "(not run yet)".to_string() } else { lines.join("\n") }))
}

/// Number(v) for the JSON values a `limit` can be.
fn js_number(v: &Value) -> f64 {
    match v {
        Value::Null => 0.0,
        Value::Bool(b) => *b as u8 as f64,
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        Value::String(s) => {
            let t = js::trim(s);
            if t.is_empty() { 0.0 } else { t.parse().unwrap_or(f64::NAN) }
        }
        Value::Array(a) if a.is_empty() => 0.0,
        Value::Array(a) if a.len() == 1 => js_number(&Value::String(js::show(Some(&a[0])))),
        _ => f64::NAN,
    }
}

/// jobAction: the action as the daemon takes it.
fn job_action(v: Option<&Value>) -> R<Value> {
    let Some(v) = v.filter(|v| v.is_object() || v.is_array()) else {
        return err("action must be an object: {kind: \"ticket\", title, body}, {kind: \"command\", command} or {kind: \"reminder\", text}");
    };
    let text = |k: &str| match get(v, k) {
        None | Some(Value::Null) => String::new(),
        x => js::show(x),
    };
    match s(v, "kind") {
        Some("ticket") => {
            let mut out = Map::new();
            out.insert("kind".into(), json!("ticket"));
            out.insert("title".into(), json!(text("title")));
            out.insert("body".into(), json!(text("body")));
            if js::has(v, "mode") {
                out.insert("mode".into(), json!(parse_mode(get(v, "mode"))?));
            }
            Ok(Value::Object(out))
        }
        Some("command") => {
            let mut out = Map::new();
            out.insert("kind".into(), json!("command"));
            out.insert("command".into(), json!(text("command")));
            if let Some(t) = get(v, "timeoutSec") {
                let n = js_number(t);
                // JSON.stringify writes NaN as null.
                out.insert("timeoutSec".into(), serde_json::Number::from_f64(n).map_or(Value::Null, Value::Number));
            }
            if let Some(l) = get(v, "ifLate") {
                out.insert("ifLate".into(), l.clone());
            }
            Ok(Value::Object(out))
        }
        Some("reminder") => Ok(json!({ "kind": "reminder", "text": text("text") })),
        _ => err("action.kind must be \"ticket\", \"command\" or \"reminder\""),
    }
}

/// A delete's `cancelJobs` as the request's query: true is "all", a list of job ids is joined; false/absent is None.
pub(super) fn cancel_jobs_arg(v: Option<&Value>) -> Result<Option<String>, String> {
    const BAD: &str = "cancelJobs must be true (every waiting job the deleted tickets scheduled) or a list of job ids from list_jobs";
    match v {
        None | Some(Value::Null) | Some(Value::Bool(false)) => Ok(None),
        Some(Value::Bool(true)) => Ok(Some("all".into())),
        Some(Value::Array(a)) => {
            let ids: Vec<&str> = a.iter().map(|x| x.as_str().map(js::trim).filter(|x| !x.is_empty() && !x.contains(','))).collect::<Option<_>>().ok_or(BAD)?;
            Ok((!ids.is_empty()).then(|| ids.join(",")))
        }
        _ => Err(BAD.into()),
    }
}

/// "1 waiting job" / "3 waiting jobs".
pub(super) fn jobs_count(n: usize) -> String {
    format!("{n} waiting job{}", if n == 1 { "" } else { "s" })
}

/// "'Post on X' (j1, in 2 hours), ..." for an answer.
pub(super) fn jobs_names(jobs: &[&Value]) -> String {
    jobs.iter().map(|j| format!("'{}' ({}, {})", sh(j, "name"), sh(j, "id"), sh(j, "when"))).collect::<Vec<_>>().join(", ")
}

fn is_reminder(j: &Value) -> bool {
    get(j, "action").is_some_and(|a| s(a, "kind") == Some("reminder"))
}

/// jobLine: id, state, time, what it does, how it went.
fn job_line(j: &Value) -> String {
    let action = get(j, "action").cloned().unwrap_or(Value::Null);
    let is_ticket = s(&action, "kind") == Some("ticket");
    let what = if is_reminder(j) {
        let chat = get(j, "chat").map(|c| format!(" in {}'s chat", sh(c, "name"))).unwrap_or_default();
        let alert = s(j, "alertWhen").map(|w| format!("; the alert on the phone waits for the end of the night, until {w}")).unwrap_or_default();
        format!("reminds the user{chat}: \"{}\"{alert}", sh(&action, "text"))
    } else if is_ticket {
        format!("ticket \"{}\"", sh(&action, "title"))
    } else {
        format!("command `{}`", js::slice(&js::squash_space(&sh(&action, "command")), 0, Some(80)))
    };
    let mut bits = vec![format!("{}  [{}]  {}: {}, {what}", sh(j, "id"), sh(j, "state"), sh(j, "name"), sh(j, "when"))];
    if t(j, "sourceTicketId") {
        let title = if t(j, "sourceTicketTitle") { format!(" (\"{}\")", sh(j, "sourceTicketTitle")) } else { String::new() };
        if t(j, "sourceGone") {
            let still = if s(j, "state") == Some("scheduled") { "; it still runs at its time" } else { "" };
            bits.push(format!("scheduled by a deleted ticket {}{title}{still}", sh(j, "sourceTicketId")));
        } else {
            bits.push(format!("scheduled by {}", sh(j, "sourceTicketId")));
        }
    }
    if let Some(c) = get(j, "changedBy").filter(|c| js::truthy(Some(c))) {
        bits.push(format!("{} by {}", sh(c, "action"), sh(c, "ticketId")));
    }
    let r = get(j, "result").filter(|r| js::truthy(Some(r)));
    if let Some(r) = r {
        if t(r, "ticketId") {
            bits.push(format!("created ticket {}", sh(r, "ticketId")));
        }
        if s(&action, "kind") == Some("command") && s(j, "state") != Some("running") && (js::has(r, "exitCode") || t(r, "timedOut")) {
            bits.push(if t(r, "timedOut") { "timed out".into() } else { format!("exit {}", sh(r, "exitCode")) });
            if let Some(d) = get(r, "durationMs") {
                bits.push(format!("{} s", js::to_fixed(d.as_f64().unwrap_or(f64::NAN) / 1000.0, 1)));
            }
        }
        if t(r, "message") && !t(r, "timedOut") {
            bits.push(sh(r, "message"));
        }
    }
    bits.join("; ")
}

/// jobText: the line and the end of its output.
fn job_text(j: &Value) -> String {
    let out = get(j, "result").and_then(|r| s(r, "output")).map(js::trim).unwrap_or("");
    if out.is_empty() {
        return job_line(j);
    }
    format!("{}\nLast output:\n{}", job_line(j), js::slice(out, -1500, None))
}

async fn schedule_job(a: &Value, cx: &Ctx) -> R<String> {
    if get(a, "action").is_some_and(|x| s(x, "kind") == Some("reminder")) {
        // It lives beside its chat, whichever board was named. The board refuses it from anywhere but a page chat.
        let slug = match cx.quick_chat() {
            Some((board, _)) => board.to_string(),
            None => cx.slug(a).await?,
        };
        let input = json!({ "name": opt_str(a, "name"), "at": req_str(a, "at")?, "action": job_action(get(a, "action"))? });
        let j = cx.client.create_job(&slug, &input, &cx.caller()).await?;
        let alert = match s(&j, "alertWhen") {
            None => "It comes as a line in this chat and an alert on the phone. Tell the user the time.".to_string(),
            Some(w) => format!("The line in this chat comes then. That is in the user's night hours and night alerts are off, so the alert on the phone waits until {w}. Tell the user both times."),
        };
        return Ok(format!(
            "Reminder {} is set for {}: \"{}\". {alert}",
            sh(&j, "id"),
            sh(&j, "when"),
            sh(get(&j, "action").unwrap_or(&Value::Null), "text")
        ));
    }
    let slug = cx.slug(a).await?;
    let input = json!({ "name": req_str(a, "name")?, "at": req_str(a, "at")?, "action": job_action(get(a, "action"))? });
    let j = cx.client.create_job(&slug, &input, &cx.caller()).await?;
    Ok(format!("Scheduled job {} on board {slug}: {} runs {}.", sh(&j, "id"), sh(&j, "name"), sh(&j, "when")))
}

async fn list_jobs(a: &Value, cx: &Ctx) -> R<String> {
    let slug = cx.slug(a).await?;
    let tid = opt_str(a, "ticketId");
    let js_ = cx.client.list_jobs(&slug, tid).await?;
    let mut jobs = js_.as_array().cloned().unwrap_or_default();
    // The reminders of this chat lie beside it, on another board than the one it works on.
    if let Some(at) = reminders_board(a, cx).filter(|_| tid.is_none())
        && let Ok(l) = cx.client.list_jobs(&at, None).await
    {
        let mine = |j: &&Value| is_reminder(j) && get(j, "chat").and_then(|c| s(c, "bot")) == cx.home_chat();
        jobs.extend(l.as_array().into_iter().flatten().filter(mine).cloned());
    }
    if jobs.is_empty() {
        return Ok(match tid {
            Some(t) => format!("Ticket {t} has no scheduled jobs."),
            None => format!("Board {slug} has no scheduled jobs."),
        });
    }
    let by = tid.map(|t| format!(" scheduled by {t}")).unwrap_or_default();
    let remote = cx.remote.is_some();
    let lines: Vec<String> = jobs.iter().map(|j| if remote { job_text(&for_remote(j)) } else { job_text(j) }).collect();
    Ok(format!("Jobs on board {slug}{by}:\n{}", lines.join("\n")))
}

/// A job as a remote agent sees it: a command job keeps its name, time, state and exit code, but its command text and
/// its output (either may hold a token or a password) are left out. Of a reminder, whose words come from the user's
/// private chat, only the time and state are left.
fn for_remote(j: &Value) -> Value {
    let mut j = j.clone();
    if is_reminder(&j) {
        j["name"] = json!("Reminder");
        j["action"] = json!({ "kind": "reminder", "text": HIDDEN_COMMAND });
        if let Some(o) = j.as_object_mut() {
            o.remove("chat");
        }
        return j;
    }
    if get(&j, "action").and_then(|a| s(a, "kind")) == Some("command") {
        j["action"] = json!({ "kind": "command", "command": HIDDEN_COMMAND });
        if let Some(r) = j.get_mut("result").and_then(Value::as_object_mut) {
            r.remove("output");
            r.remove("message");
        }
    }
    j
}

/// What a remote agent sees in place of a command job's command or a reminder's words.
const HIDDEN_COMMAND: &str = "(hidden from remote agents)";

/// Where this chat's reminders lie, when that isn't the board its tools mean (`Ctx::chat_board`) and none is named.
fn reminders_board(a: &Value, cx: &Ctx) -> Option<String> {
    let (saved_on, _) = cx.quick_chat()?;
    (opt_str(a, "profile").is_none() && cx.chat_board() != Some(saved_on)).then(|| saved_on.to_string())
}

/// The board of the job `id` names: the one meant, or for a reminder of this chat the one it lies on.
async fn job_board(a: &Value, cx: &Ctx) -> R<String> {
    if let Some(at) = reminders_board(a, cx)
        && let Some(id) = opt_str(a, "id")
        && let Ok(l) = cx.client.list_jobs(&at, None).await
        && l.as_array().into_iter().flatten().any(|j| is_reminder(j) && s(j, "id") == Some(id))
    {
        return Ok(at);
    }
    cx.slug(a).await
}

async fn update_job(a: &Value, cx: &Ctx) -> R<String> {
    let slug = job_board(a, cx).await?;
    let mut patch = Map::new();
    if let Some(n) = s(a, "name") {
        patch.insert("name".into(), json!(n));
    }
    if let Some(at) = s(a, "at") {
        patch.insert("at".into(), json!(at));
    }
    if js::has(a, "action") {
        match job_action(get(a, "action")) {
            Ok(x) => {
                patch.insert("action".into(), x);
            }
            Err(e) => return err(format!("{}: send the whole action (kind and all its fields), not only the part you change", e.text())),
        }
    }
    if patch.is_empty() {
        return err("nothing to change: pass name, at or action");
    }
    let j = cx.client.update_job(&slug, req_str(a, "id")?, &Value::Object(patch), &cx.caller()).await?;
    Ok(format!("Updated: {}", job_line(&j)))
}

async fn cancel_job(a: &Value, cx: &Ctx) -> R<String> {
    let slug = job_board(a, cx).await?;
    let j = cx.client.job_action(&slug, req_str(a, "id")?, "cancel", &cx.caller()).await?;
    Ok(format!("Cancelled: {}", job_line(&j)))
}

async fn run_job_now(a: &Value, cx: &Ctx) -> R<String> {
    let slug = job_board(a, cx).await?;
    let j = cx.client.job_action(&slug, req_str(a, "id")?, "run", &cx.caller()).await?;
    if s(&j, "state") == Some("failed") {
        let msg = get(&j, "result").and_then(|r| get(r, "message")).filter(|m| !m.is_null()).map_or("unknown error".into(), |m| js::show(Some(m)));
        return err(format!("job {} failed: {msg}", sh(&j, "id")));
    }
    if is_reminder(&j) {
        return Ok(format!("Told now: {}", job_line(&j)));
    }
    if let Some(tid) = get(&j, "result").filter(|r| t(r, "ticketId")) {
        return Ok(format!("Started: created ticket {}, your teammate is working on it.", sh(tid, "ticketId")));
    }
    Ok(format!("Started: {}. Check list_jobs for its exit code and output.", job_line(&j)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn job_lines() {
        let j = json!({"id": "j_1", "state": "done", "name": "N", "when": "Tue", "action": {"kind": "command", "command": "echo  hi"}, "result": {"exitCode": 0, "durationMs": 1234, "output": "x"}});
        assert_eq!(job_line(&j), "j_1  [done]  N: Tue, command `echo hi`; exit 0; 1.2 s");
        assert_eq!(job_text(&j), "j_1  [done]  N: Tue, command `echo hi`; exit 0; 1.2 s\nLast output:\nx");
        let mut j2 = j.clone();
        j2["result"]["message"] = json!("token=abc");
        j2["action"]["env"] = json!({ "TOKEN": "abc" });
        assert_eq!(job_text(&for_remote(&j2)), "j_1  [done]  N: Tue, command `(hidden from remote agents)`; exit 0; 1.2 s");
    }

    #[test]
    fn a_reminder_says_its_words_and_a_remote_agent_does_not_get_them() {
        let j = json!({"id": "j_5", "state": "scheduled", "name": "Call the printer", "when": "Tue 20 Oct 17:00 (in 2 hours)", "action": {"kind": "reminder", "text": "Call the printer"}, "chat": {"bot": "aa", "name": "Pip"}});
        assert_eq!(job_line(&j), "j_5  [scheduled]  Call the printer: Tue 20 Oct 17:00 (in 2 hours), reminds the user in Pip's chat: \"Call the printer\"");
        assert_eq!(job_line(&for_remote(&j)), "j_5  [scheduled]  Reminder: Tue 20 Oct 17:00 (in 2 hours), reminds the user: \"(hidden from remote agents)\"");
    }

    #[test]
    fn a_job_of_a_deleted_ticket_says_so() {
        let j = json!({"id": "j_2", "state": "scheduled", "name": "Post", "when": "in 2 hours", "action": {"kind": "ticket", "title": "T"}, "sourceTicketId": "t_1", "sourceTicketTitle": "Launch", "sourceGone": true});
        assert_eq!(job_line(&j), "j_2  [scheduled]  Post: in 2 hours, ticket \"T\"; scheduled by a deleted ticket t_1 (\"Launch\"); it still runs at its time");
        let live = json!({"id": "j_3", "state": "scheduled", "name": "P", "when": "w", "action": {"kind": "ticket", "title": "T"}, "sourceTicketId": "t_1", "sourceTicketTitle": "Launch"});
        assert_eq!(job_line(&live), "j_3  [scheduled]  P: w, ticket \"T\"; scheduled by t_1");
        let cancelled = json!({"id": "j_4", "state": "cancelled", "name": "Post", "when": "Tue", "action": {"kind": "ticket", "title": "T"}, "sourceTicketId": "t_1", "sourceGone": true});
        assert_eq!(job_line(&cancelled), "j_4  [cancelled]  Post: Tue, ticket \"T\"; scheduled by a deleted ticket t_1");
    }

    #[test]
    fn cancel_jobs_argument() {
        assert_eq!(cancel_jobs_arg(None), Ok(None));
        assert_eq!(cancel_jobs_arg(Some(&json!(false))), Ok(None));
        assert_eq!(cancel_jobs_arg(Some(&json!(true))), Ok(Some("all".into())));
        assert_eq!(cancel_jobs_arg(Some(&json!(["a", " b "]))), Ok(Some("a,b".into())));
        assert_eq!(cancel_jobs_arg(Some(&json!([]))), Ok(None));
        assert!(cancel_jobs_arg(Some(&json!("all"))).is_err());
        assert!(cancel_jobs_arg(Some(&json!(["a,b"]))).is_err());
        assert!(cancel_jobs_arg(Some(&json!([1]))).is_err());
    }

    #[test]
    fn numbers_for_limits() {
        assert_eq!(js_number(&json!("7")), 7.0);
        assert!(js_number(&json!("x")).is_nan());
    }
}
